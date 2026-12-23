// AW-027: a blocker raised because a read of outside context failed rechecks by itself on the bounded timer schedule,
// releases the held work when the read works again, and reaches the owner only when every recheck failed.
// The controller's own methods against a real store, with its clock moved by the test; no worker, network or GitHub.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { declaration, environment, skipWithoutSqlite, SQLITE } from './helpers.mjs';

const { Store } = SQLITE ? await import('../../src/supervisor/store.mjs') : {};
const { Controller } = SQLITE ? await import('../../src/supervisor/controller.mjs') : {};
const { campaignStart } = SQLITE ? await import('../../src/supervisor/api.mjs') : {};
const { OUTSIDE_READ_UNAVAILABLE } = SQLITE ? await import('../../src/supervisor/adapters/research-context.mjs') : {};
const { RECHECK_SCHEDULE } = SQLITE ? await import('../../src/supervisor/owner-intervention.mjs') : {};

test('a failed outside read is repeated by itself, frees the work when it passes and is the owner\'s only after every recheck failed', { skip: skipWithoutSqlite }, async (t) => {
  const env = environment();
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  t.after(() => { store.close(); env.cleanup(); });
  campaignStart(store, declaration({ campaignId: 'camp' }));
  let now = Date.now();
  // With the scheduler on, a step only offers candidates: nothing is dispatched behind the test's back.
  const config = { ...env.config, scheduler: { enabled: true }, ownerIntervention: { enabled: true, deliver: true } };
  const controller = new Controller({ store, config, dataDir: env.dataDir, now: () => now, fault: null,
    notifier: { name: 'fake', live: true, send: async () => ({ delivered: true }) }, sampler: { sample: () => null } });
  controller.launch = async () => {};
  await controller.step('camp');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM operations').n, 0);
  const ctx = { id: 'camp', generation: controller.held.get('camp') };
  const advance = (ms) => { now += ms; store.run('UPDATE leases SET expires_at = ?', now + 3_600_000); };
  const decl = store.campaign('camp').declaration;
  // What dispatch does when the read fails (controller.mjs dispatch): no run is recorded, the blocker is raised.
  const readFails = () => controller.fenced(ctx, () => controller.raiseBlocker(ctx, decl, { kind: 'research-context', class: 'B2',
    reason: `${OUTSIDE_READ_UNAVAILABLE}: repos/example-org/sampleapp/pulls?state=closed`, requestedAction: 'Restore read-only GitHub evidence access, then recheck.' }, now));
  const record = () => store.get("SELECT * FROM blockers WHERE dependency = 'research-context'");
  const alerts = () => store.all('SELECT kind FROM owner_notifications').map((row) => row.kind);
  const intervals = RECHECK_SCHEDULE.B2.intervalsMs;

  readFails();
  assert.deepEqual([record().status, record().next_recheck_at, alerts().length], ['open', now + intervals[0], 0], 'timed, and the owner is not told yet');
  assert.ok(controller.heldTasks('camp').has('T1'));
  // A record from before AW-027 has no recheck time: its rechecks start at the next tick.
  store.run('UPDATE blockers SET next_recheck_at = NULL');
  controller.ownerInterventionTick(ctx);
  assert.deepEqual([record().status, record().probe?.taskId, store.campaign('camp').blocker], ['rechecking', 'T1', null], 'one held task is released to repeat the read');
  assert.ok(!controller.heldTasks('camp').has('T1') && controller.heldTasks('camp').has('T2'));
  // The read works and the run returns a result: the blocker closes, everything is released, nobody was alerted.
  controller.fenced(ctx, () => controller.probeSucceeded(ctx, 'T1', { detail: 'implement run returned a structured result' }, now));
  assert.deepEqual([record().status, controller.heldTasks('camp').size, alerts().length], ['resolved', 0, 0]);

  // It fails again later, and this time every recheck fails the same way.
  advance(60_000);
  readFails();
  assert.deepEqual([record().episode, record().recheck_attempts, alerts().length], [2, 0, 0]);
  for (const [index, wait] of intervals.entries()) {
    advance(wait - 60_000);
    controller.ownerInterventionTick(ctx);
    assert.equal(record().status, 'open', 'not due yet');
    advance(2 * 60_000);
    controller.ownerInterventionTick(ctx);
    assert.equal(record().status, 'rechecking');
    readFails();
    assert.deepEqual([record().status, record().recheck_attempts], ['open', index + 1]);
    assert.equal(alerts().length, index + 1 < intervals.length ? 0 : 1, 'the owner is told once, after the last recheck');
  }
  assert.deepEqual([alerts(), record().next_recheck_at], [['initial'], null]);
  assert.match(store.get('SELECT message FROM owner_notifications').message.blocked, new RegExp(`It was repeated ${intervals.length} time\\(s\\) and failed each time`), 'the alert says how often the read was repeated');
  advance(30 * 60_000);
  controller.ownerInterventionTick(ctx);
  assert.equal(record().status, 'open', 'the rechecks are used up: it waits for the owner');
  // The owner asks for one more recheck and it fails too: the record counts it, and nothing is announced again.
  const told = record().summary;
  controller.fenced(ctx, () => controller.recheckBlocker(ctx, record(), 'owner-recheck', now));
  assert.equal(record().status, 'rechecking');
  readFails();
  assert.deepEqual([record().status, record().summary, alerts()], ['open', told.replace(`repeated ${intervals.length} time`, `repeated ${intervals.length + 1} time`), ['initial']]);
  assert.equal(store.get("SELECT COUNT(*) AS n FROM journal WHERE kind = 'blocker-self-recheck-used-up'").n, 1);

  // The read works again, and fails once more later. This time the owner starts the second of the three rechecks: the
  // words do not claim that AIWorks made all three by itself.
  controller.fenced(ctx, () => controller.recheckBlocker(ctx, record(), 'owner-recheck', now));
  controller.fenced(ctx, () => controller.probeSucceeded(ctx, 'T1', { detail: 'implement run returned a structured result' }, now));
  assert.equal(record().status, 'resolved');
  advance(60_000);
  readFails();
  assert.deepEqual([record().episode, record().recheck_attempts], [3, 0]);
  for (const [index] of intervals.entries()) {
    if (index === 1) controller.fenced(ctx, () => controller.recheckBlocker(ctx, record(), 'owner-recheck', now));
    else { advance(record().next_recheck_at - now + 60_000); controller.ownerInterventionTick(ctx); }
    assert.deepEqual([record().status, record().probe?.trigger], ['rechecking', index === 1 ? 'owner-recheck' : 'timer']);
    readFails();
  }
  assert.deepEqual([record().recheck_attempts, record().next_recheck_at, alerts()], [intervals.length, null, ['initial', 'initial']]);
  assert.match(record().summary, new RegExp(`It was repeated ${intervals.length} time\\(s\\) and failed each time; AIWorks does not repeat it by itself any more\\.$`));
  assert.doesNotMatch(record().summary, /by itself \d+ time/, 'two were by timer and one was the owner\'s: no "by itself 3 times"');
  // A record written before this wording gets the new sentence in place of the old one, not after it.
  store.run('UPDATE blockers SET summary = ? WHERE fingerprint = ?', `${OUTSIDE_READ_UNAVAILABLE}: x AIWorks repeated the read by itself 3 time(s) and it failed each time.`, record().fingerprint);
  controller.fenced(ctx, () => controller.selfRecheckUsedUp(ctx, decl, record(), now));
  assert.equal(record().summary, `${OUTSIDE_READ_UNAVAILABLE}: x It was repeated ${intervals.length} time(s) and failed each time; AIWorks does not repeat it by itself any more.`);
  controller.release();
});
