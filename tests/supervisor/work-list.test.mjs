// LO L5 (docs/design/LOCAL_OPERATION.md section 9, slice SELF5): the local work list in a disposable store. Append-only
// comments, the idempotency key across a restart, numbering that keeps imported issue numbers, the body bound and the
// credential check. No git, network or GitHub call.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { addComment, comments, createItem, followUp, item, items, settleDoneTwin, settleSubject, subjectLabel } from '../../src/supervisor/work-list.mjs';
import { campaignStart } from '../../src/supervisor/api.mjs';
import { declaration } from './helpers.mjs';

const NOW = 1_760_000_000_000;

function rig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-work-list-'));
  const stores = [];
  const open = (options) => { const store = new Store(join(dir, 'supervisor.db'), options); stores.push(store); return store; };
  t.after(() => { for (const store of stores) try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
  return { open, store: open() };
}
const code = (expected) => (error) => error.code === expected;

test('comments are append-only and a repeated idempotency key after a restart records nothing', (t) => {
  const { open, store } = rig(t);
  const { number } = createItem(store, { kind: 'review', title: 'Verified head of SELF5', authorKind: 'supervisor', now: NOW });
  const first = addComment(store, { number, idempotencyKey: 'repair:run-1', body: 'Repair head abc.', authorKind: 'supervisor', now: NOW });
  assert.equal(first.created, true);
  assert.throws(() => store.run('UPDATE work_item_comments SET body = ? WHERE seq = ?', 'rewritten', first.comment.seq), /append-only/);
  assert.throws(() => store.run('DELETE FROM work_item_comments WHERE seq = ?', first.comment.seq), /append-only/);
  assert.throws(() => store.run('DELETE FROM work_items WHERE number = ?', number), /never deleted/);
  store.close();

  // A crash after recording: the restarted supervisor repeats the same comment with the same key.
  const reopened = open();
  const again = addComment(reopened, { number, idempotencyKey: 'repair:run-1', body: 'Repair head abc.', authorKind: 'supervisor', now: NOW + 1 });
  assert.equal(again.created, false);
  assert.equal(again.comment.seq, first.comment.seq);
  assert.deepEqual(comments(reopened, number).map((comment) => comment.body), ['Repair head abc.']);
  assert.equal(addComment(reopened, { number, idempotencyKey: 'repair:run-2', body: 'Second head.', authorKind: 'supervisor', now: NOW + 2 }).created, true);
  assert.deepEqual(comments(reopened, number).map((comment) => comment.idempotency_key), ['repair:run-1', 'repair:run-2']);
});

test('secret-like text is refused and nothing is stored', (t) => {
  const { store } = rig(t);
  const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
  assert.throws(() => createItem(store, { kind: 'finding', title: 'Leak', body: `use ${token} to push`, authorKind: 'import', number: 7, now: NOW }), code('WORK_ITEM_SECRET'));
  assert.throws(() => createItem(store, { kind: 'finding', title: `API_KEY=${'s3cr3tValue'.repeat(2)}`, authorKind: 'owner', now: NOW }), code('WORK_ITEM_SECRET'));
  assert.throws(() => createItem(store, { kind: 'finding', title: 'Labels', labels: [token], authorKind: 'owner', now: NOW }), code('WORK_ITEM_SECRET'));
  assert.deepEqual(items(store), []);
  const { number } = createItem(store, { kind: 'note', title: 'Clean', body: 'API_KEY=<your-key> is a placeholder', authorKind: 'owner', now: NOW });
  assert.throws(() => addComment(store, { number, idempotencyKey: 'k', body: ['-----BEGIN RSA', 'PRIVATE KEY-----\nMIIE'].join(' '), authorKind: 'supervisor', now: NOW }), code('WORK_ITEM_SECRET'));
  assert.deepEqual(comments(store, number), []);
});

test('a retry of the same work shares one not-done item, and only a clean finish of that work closes it', (t) => {
  const { store } = rig(t);
  const decl = { purpose: 'Analyse request 7', target: { repository: 'example/app' }, tasks: [{ id: 'ANALYZE', title: 'Analyse', goal: 'Analyse request 7.' }] };
  const subject = subjectLabel(decl, 'ANALYZE');
  const notDone = (campaignId, extra = {}) => followUp(store, { campaignId, taskId: 'ANALYZE', key: 'not-done', subject, now: NOW,
    title: 'Finish ANALYZE', body: 'Not done.', fallback: 'Not done.', ...extra });
  const first = notDone('analyse-7-a');
  assert.equal(notDone('analyse-7-b').number, first.number, 'the retry comments on the open item instead of adding one');
  assert.equal(notDone('analyse-7-b').number, first.number);
  assert.equal(comments(store, first.number).length, 1, 'a repeated retry report records nothing twice');
  const other = followUp(store, { campaignId: 'analyse-8-a', taskId: 'ANALYZE', key: 'not-done', subject: subjectLabel({ ...decl, purpose: 'Analyse request 8' }, 'ANALYZE'),
    now: NOW, title: 'Finish ANALYZE', body: 'Not done.', fallback: 'Not done.' });
  const defects = followUp(store, { campaignId: 'analyse-7-a', taskId: 'ANALYZE', key: 'abc123', subject, now: NOW, title: 'Fix the known defects', body: 'Defects.', fallback: 'Defects.' });
  assert.deepEqual(settleSubject(store, { subject, campaignId: 'analyse-7-c', taskId: 'ANALYZE', now: NOW }), [first.number]);
  assert.equal(item(store, first.number).state, 'closed');
  assert.equal(item(store, other.number).state, 'open', 'other work stays open');
  assert.equal(item(store, defects.number).state, 'open', 'known defects are not shown fixed by a later pass');
  assert.equal(subjectLabel({ target: { repository: 'example/app' } }, 'ANALYZE'), null, 'no purpose, no subject');
  assert.notEqual(subjectLabel({ ...decl, tasks: [{ id: 'ANALYZE', title: 'Analyse', goal: 'Another goal.' }] }, 'ANALYZE'), subject, 'another goal under a reused purpose is other work');
});

test('a request resubmitted in another batch is one subject, and a twin settles a new not-done item only when it became done while that campaign ran', (t) => {
  const { store } = rig(t);
  const develop = (campaignId, batch, request) => declaration({ campaignId, tasks: [{ id: 'DEVELOP', issue: 91, title: `Develop: package ${batch}, request ${request}`,
    deliverable: 'report', goal: 'Carry out the request in the constraints.', dependsOn: [], acceptance: ['report exists'], references: ['AGENTS.md'] }] });
  const purpose = (decl, batch, request) => ({ ...decl, purpose: `Develop on stage: package ${batch}, request ${request}` });
  const start = (campaignId, batch, request, at) => { const decl = purpose(develop(campaignId, batch, request), batch, request); campaignStart(store, decl, at); return decl; };
  const done = (campaignId, at) => {
    store.patch('tasks', { campaign_id: campaignId, task_id: 'DEVELOP' }, store.task(campaignId, 'DEVELOP').version, { state: 'done' }, at);
    store.journal(campaignId, 'published', { task: 'DEVELOP' }, at);
  };
  const subjectOf = (batch, request) => subjectLabel(purpose(develop('x', batch, request), batch, request), 'DEVELOP');
  assert.equal(subjectOf(24, 17), subjectOf(25, 17), 'the batch a request was sent in is not part of its subject');
  assert.notEqual(subjectOf(24, 17), subjectOf(24, 18), 'another request is other work');
  const transfer = (batch) => subjectLabel({ target: { repository: 'example/app' }, purpose: `Move package ${batch} to test`,
    tasks: [{ id: 'MOVE', title: `Move package ${batch}`, goal: 'Move the package.' }] }, 'MOVE');
  assert.notEqual(transfer(24), transfer(25), 'a batch named alone is the work itself');

  // Done before the resubmission was registered: that is what the resubmission was registered to redo.
  start('request-17-a', 24, 17, NOW); done('request-17-a', NOW + 10);
  const decl = start('request-17-b', 25, 17, NOW + 20);
  start('request-17-c', 26, 17, NOW + 30);
  const subject = subjectLabel(decl, 'DEVELOP');
  const notDone = followUp(store, { campaignId: 'request-17-b', taskId: 'DEVELOP', key: 'not-done', subject, now: NOW + 50,
    title: 'Finish DEVELOP', body: 'Not done.', fallback: 'Not done.' });
  assert.equal(settleDoneTwin(store, { number: notDone.number, subject, campaignId: 'request-17-b', now: NOW + 50 }), null, 'a step done before this campaign was registered never settles it');
  assert.equal(item(store, notDone.number).state, 'open');
  // A twin registered while it ran became done after it was registered.
  done('request-17-c', NOW + 40);
  const control = (value) => store.patch('campaigns', { id: 'request-17-c' }, store.campaign('request-17-c').version, { control: value }, NOW + 45);
  control('cancelled');
  assert.equal(settleDoneTwin(store, { number: notDone.number, subject, campaignId: 'request-17-b', now: NOW + 50 }), null, 'a cancelled campaign never merges its published result');
  control('finished');
  assert.deepEqual(settleDoneTwin(store, { number: notDone.number, subject, campaignId: 'request-17-b', now: NOW + 50 }), { campaignId: 'request-17-c', taskId: 'DEVELOP' });
  assert.equal(item(store, notDone.number).state, 'closed', 'the twin that finished while it ran settles it');
});
