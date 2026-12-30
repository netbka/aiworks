import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { campaignStart } from '../../src/supervisor/api.mjs';
import { farmConnection } from '../../src/dashboard/portal.mjs';
import { applyScopedControl } from '../../src/dashboard/supervisor.mjs';
import { openPortal, pairing, portalCommand } from '../../src/supervisor/portal/operator.mjs';
import { command, snapshot } from '../../src/supervisor/portal/control.mjs';
import { declaration } from './helpers.mjs';

const portal = 'https://portal.example.test';
const project = 'example-org/sampleapp';
const code = '1234-5678-ABCD-EFGH';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'farm-'));
  const store = new Store(join(dir, 'supervisor.db'));
  const db = openPortal(dir);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const credentialStore = { kind: 'env-file', path: join(dir, 'test.env') };
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ campaignApi: { credentialStore } }));
  for (const id of ['a', 'b']) {
    const d = declaration({ campaignId: 'private-goal-' + id });
    // A bare T1 also occurs in ISO timestamps from 10:00 through 19:59 UTC.
    for (const task of d.tasks) {
      task.id = 'private-task-' + task.id;
      task.dependsOn = task.dependsOn.map(key => 'private-task-' + key);
    }
    if (id === 'b') d.target.repository = 'example-org/other';
    campaignStart(store, d);
  }
  const farm = randomUUID();
  const call = async (...args) => {
    let out;
    await portalCommand(dir, args, data => { out = data; });
    return out;
  };
  const send = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ farmId: farm, status: 'pending' }, { status: 201 }));
  const pair = () => call('pair', '--portal', portal, '--name', 'North', '--code', code);
  const approve = () => call('approve', '--portal', portal, '--farm', farm);
  const share = () => call('share', '--project', project, '--name', 'Oak');
  return { store, db, dir, call, farm, send, pair, approve, share, credentialStore };
}

test('pairing requires TLS and two matching identifiers, never exposes the pairing secret, and revocation removes access', async t => {
  const { db, dir, call, farm, send, pair, approve, share, credentialStore } = fixture(t);
  await assert.rejects(call('pair', '--portal', 'http://portal.example.test', '--code', code));
  assert.equal(send.mock.callCount(), 0);
  send.mock.mockImplementationOnce(async () => new Response(null, { status: 400 }));
  await assert.rejects(pair(), /expired/);
  send.mock.mockImplementationOnce(async () => Response.json({ status: 'pending' }, { status: 201 }));
  await assert.rejects(pair(), /unknown/);
  assert.equal(pairing(db), null);
  const pending = await pair();
  assert.equal(send.mock.calls.at(-1).arguments[1].redirect, 'error');
  assert.doesNotMatch(JSON.stringify([pending, pairing(db)]), /1234-5678-ABCD-EFGH|12345678ABCDEFGH|PRIVATE KEY|privateKey/);
  await assert.rejects(call('connect'), /Approve/);
  await assert.rejects(share());
  await assert.rejects(call('approve', '--portal', 'https://other.example.test', '--farm', farm));
  await assert.rejects(call('approve', '--portal', portal, '--farm', randomUUID()));
  await approve();
  await share();
  const file = join(dir, 'config.json');
  writeFileSync(file, '{');
  await assert.rejects(call('revoke', '--farm', farm), /disabled/);
  assert.equal(pairing(db).approved, false);
  assert.deepEqual(pairing(db).projects, []);
  await assert.rejects(approve());
  await assert.rejects(call('connect'));
  writeFileSync(file, JSON.stringify({ campaignApi: { credentialStore } }));
  await call('revoke', '--farm', farm);
  assert.equal(pairing(db), null);
  await assert.rejects(call('connect'));
});

test('a scoped project grant stops working on withdrawal, never affects another project and cannot replay a pause', async t => {
  const { store, db, dir, call, farm, pair, approve, share } = fixture(t);
  await pair();
  await approve();
  const view = () => snapshot(dir, pairing(db));
  assert.deepEqual(view().state.projects, []);
  await share();
  const person = randomUUID();
  const permission = (action, kind) => call(action, '--project', project, '--command', kind, '--person', person);
  await permission('allow', 'pauseProject');
  const { hello, state, bindings } = view();
  assert.equal(hello.projects.length, 1);
  assert.equal(state.projects[0].tasks.length, 2);
  assert.doesNotMatch(JSON.stringify({ hello, state }), /example-org|private-goal|first task|private-task-/);
  const { projectId } = hello.projects[0];
  const message = () => ({ type: 'command', contractVersion: 2, commandId: randomUUID(), kind: 'pauseProject',
    issuedAt: new Date().toISOString(), args: { projectId }, requestedBy: { personId: person, role: 'admin', via: 'cabinet' } });
  const run = (msg, goals = bindings) => command(db, dir, farm, msg, goals);
  assert.equal(run({ ...message(), args: { projectId: randomUUID() } }).reasonCode, 'kindNotAllowed');
  assert.equal(run({ ...message(), requestedBy: { ...message().requestedBy, personId: randomUUID() } }).reasonCode, 'kindNotAllowed');
  assert.equal(run({ ...message(), issuedAt: new Date(Date.now() - 301000).toISOString() }).reasonCode, 'expired');
  assert.equal(run({ ...message(), issuedAt: new Date(Date.now() + 61000).toISOString() }).reasonCode, 'invalid');
  const queued = message();
  await permission('disallow', 'pauseProject');
  assert.equal(run(queued).reasonCode, 'kindNotAllowed');
  assert.equal(store.campaign('private-goal-a').control, 'registered');
  await permission('allow', 'pauseProject');
  const pause = message();
  const reply = run(pause);
  assert.equal(reply.status, 'done');
  assert.equal(store.campaign('private-goal-a').control, 'paused');
  assert.equal(store.campaign('private-goal-b').control, 'registered');
  assert.deepEqual(run(pause), reply);
  assert.equal(run({ ...pause, kind: 'resumeProject' }).reasonCode, 'invalid');
  db.prepare("UPDATE receipts SET reason='pending' WHERE id=?").run(pause.commandId);
  assert.deepEqual(run(pause), reply);
  assert.equal(store.get("SELECT count(*) AS n FROM journal WHERE kind='paused'").n, 1);
  await call('unshare', '--project', project);
  assert.equal(run(message()).reasonCode, 'kindNotAllowed');
  assert.deepEqual(view().state.projects, []);
});

test('a locally paused project cannot be resumed by a remote manager', async t => {
  const { db, dir, call, farm, pair, approve, share } = fixture(t);
  await pair();
  await approve();
  await share();
  const personId = randomUUID();
  await call('allow', '--project', project, '--command', 'resumeProject', '--person', personId);
  const { projectId } = pairing(db).projects[0];
  const view = () => snapshot(dir, pairing(db)).bindings;
  applyScopedControl(dir, { action: 'pause', requestId: randomUUID(), scope: 'project', project, goals: view().get(projectId).pause });
  const result = command(db, dir, farm, { type: 'command', contractVersion: 2, commandId: randomUUID(), kind: 'resumeProject',
    issuedAt: new Date().toISOString(), args: { projectId }, requestedBy: { personId, role: 'admin', via: 'cabinet' } }, view());
  assert.equal(result.reasonCode, 'wrongState');
});

test('a retry advances one scheduled worker failure without releasing a blocker or exposing its private details', async t => {
  const { db, store, dir, call, farm, pair, approve } = fixture(t);
  await pair();
  await approve();
  await call('share', '--project', project, '--name', 'Oak', '--visibility', 'titles');
  const personId = randomUUID();
  await call('allow', '--project', project, '--command', 'retry', '--person', personId);
  const key = { campaign_id: 'private-goal-a', task_id: 'private-task-T1' };
  const read = () => store.task(key.campaign_id, key.task_id);
  const update = values => store.patch('tasks', key, read().version, values, Date.now());
  const retry_at = Date.now() + 60000;
  update({ failures: { timeout: 1 }, last_error: 'timeout: PRIVATE LOG', retry_at });
  const before = snapshot(dir, pairing(db));
  assert.doesNotMatch(JSON.stringify(before.state), /PRIVATE|private-goal|example-org|first task|private-task-/);
  const { taskId } = before.state.projects[0].tasks.find(task => task.state === 'failed');
  const message = () => ({ type: 'command', commandId: randomUUID(), kind: 'retry', contractVersion: 2,
    issuedAt: new Date().toISOString(), args: { taskId }, requestedBy: { personId, role: 'admin', via: 'cabinet' } });
  const run = (msg, view = before) => command(db, dir, farm, msg, view.bindings);
  assert.equal(run({ ...message(), requestedBy: { ...message().requestedBy, personId: randomUUID() } }).reasonCode, 'kindNotAllowed');
  update({ blocked: { class: 'B3' } });
  assert.equal(run(message()).reasonCode, 'wrongState');
  assert.equal(read().retry_at, retry_at);
  assert.equal(read().blocked.class, 'B3');
  update({ blocked: null });
  const fresh = snapshot(dir, pairing(db));
  const msg = message();
  assert.equal(run(msg, fresh).status, 'done');
  assert.ok(read().retry_at < retry_at);
  assert.equal(read().failures.timeout, 1);
  assert.equal(run(msg, fresh).status, 'done');
  assert.equal(store.get("SELECT count(*) AS n FROM journal WHERE kind='portal-retry'").n, 1);
});

test('stale dashboard edits cannot grant control of a replacement share', async t => {
  const { call, pair, approve, share, dir } = fixture(t);
  await pair();
  await approve();
  await share();
  const stale = await call('status');
  await call('unshare', '--project', project);
  await share();
  await assert.rejects(portalCommand(dir, ['allow', '--project', project, '--command', 'pauseProject', '--person', randomUUID()],
    () => {}, { revision: stale.revision }), /changed/);
  assert.deepEqual((await call('status')).projects[0].permissions, []);
});

test('a changed or broken origin pin prevents automatic disclosure and still allows revocation', async t => {
  const { dir, call, pair, approve, farm } = fixture(t);
  await pair();
  await approve();
  const manager = farmConnection(dir);
  t.after(() => manager.close());
  const file = join(dir, 'portal-origin.txt');
  const { revision } = await call('status');
  await portalCommand(dir, ['start'], () => {}, { revision });
  const current = await call('status');
  for (const pin of ['https://other.example.test', 'bad pin']) {
    writeFileSync(file, pin);
    await manager.restore();
    assert.equal(manager.state().status, 'address');
    await assert.rejects(manager.request({ action: 'start', revision: current.revision }));
    await assert.rejects(call('share', '--project', project, '--name', 'Oak'));
  }
  await manager.request({ action: 'revoke', farm, revision: current.revision });
  assert.equal((await call('status')).paired, false);
});

test('stopping a managed connector fences commands already read from its socket', async t => {
  const { db, store, dir, call, farm, pair, approve, share } = fixture(t);
  await pair();
  await approve();
  await share();
  const personId = randomUUID();
  await call('allow', '--project', project, '--command', 'pauseProject', '--person', personId);
  const control = async action => portalCommand(dir, [action], () => {}, { revision: (await call('status')).revision });
  await control('start');
  const { hello, bindings } = snapshot(dir, pairing(db));
  const message = { type: 'command', contractVersion: 2, commandId: randomUUID(), kind: 'pauseProject',
    issuedAt: new Date().toISOString(), args: { projectId: hello.projects[0].projectId }, requestedBy: { personId, role: 'admin', via: 'cabinet' } };
  await control('stop');
  assert.equal(command(db, dir, farm, message, bindings, farm).reasonCode, 'kindNotAllowed');
  assert.equal(store.campaign('private-goal-a').control, 'registered');
});
