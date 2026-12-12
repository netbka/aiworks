// LO L5 (docs/design/LOCAL_OPERATION.md section 9, slice SELF5): the local work list in a disposable store. Append-only
// comments, the idempotency key across a restart, numbering that keeps imported issue numbers, the body bound and the
// credential check. No git, network or GitHub call.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { addComment, comments, createItem, followUp, item, items, doneTwins, settleByTwin, subjectLabel } from '../../src/supervisor/work-list.mjs';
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

test('a retry of the same work shares one not-done item', (t) => {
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
  assert.notEqual(other.number, first.number, 'other work gets its own item');
  assert.equal(subjectLabel({ target: { repository: 'example/app' } }, 'ANALYZE'), null, 'no purpose, no subject');
  assert.notEqual(subjectLabel({ ...decl, tasks: [{ id: 'ANALYZE', title: 'Analyse', goal: 'Another goal.' }] }, 'ANALYZE'), subject, 'another goal under a reused purpose is other work');
});

test('a request resubmitted in another batch is one subject, and a twin settles a not-done item only when it was done cleanly after that work was registered and its result landed', (t) => {
  const { store } = rig(t);
  let deliverable = 'report';
  const develop = (campaignId, batch, request) => declaration({ campaignId, tasks: [{ id: 'DEVELOP', issue: 91, title: `Develop: package ${batch}, request ${request}`,
    deliverable, goal: 'Carry out the request in the constraints.', dependsOn: [], acceptance: ['report exists'], references: ['AGENTS.md'] }] });
  const purpose = (decl, batch, request) => ({ ...decl, purpose: `Develop on stage: package ${batch}, request ${request}` });
  const start = (campaignId, batch, request, at) => { const decl = purpose(develop(campaignId, batch, request), batch, request); campaignStart(store, decl, at); return decl; };
  const head = 'a'.repeat(40);
  const done = (campaignId, at, verification = {}) => {
    store.patch('tasks', { campaign_id: campaignId, task_id: 'DEVELOP' }, store.task(campaignId, 'DEVELOP').version, { state: 'done', verified_sha: head, verification }, at);
    store.journal(campaignId, 'published', { task: 'DEVELOP', sha: head }, at);
  };
  const control = (campaignId, value) => store.patch('campaigns', { id: campaignId }, store.campaign(campaignId).version, { control: value }, NOW + 45);
  const notDoneOf = (campaignId, decl) => followUp(store, { campaignId, taskId: 'DEVELOP', key: 'not-done', subject: subjectLabel(decl, 'DEVELOP'), now: NOW + 50,
    title: 'Finish DEVELOP', body: 'Not done.', fallback: 'Not done.' }).number;
  const twins = (number) => doneTwins(store, number).map((twin) => [twin.campaignId, Boolean(twin.landed)]);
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
  const number = notDoneOf('request-17-b', decl);
  assert.deepEqual(twins(number), [], 'a step done before this campaign was registered never settles it');
  // A twin registered while it ran became done after it was registered.
  done('request-17-c', NOW + 40);
  control('request-17-c', 'cancelled');
  assert.deepEqual(twins(number), [], 'a report of a cancelled campaign settles nothing');
  control('request-17-c', 'finished');
  const [twin] = doneTwins(store, number);
  assert.equal(settleByTwin(store, { number, ...twin, now: NOW + 60 }), true);
  assert.equal(item(store, number).state, 'closed', 'the twin that finished while it ran settles it');

  // A commit step is done once its pull request is published; that pull request may be closed without a merge (#157).
  deliverable = 'commit';
  const commit = start('request-18-a', 24, 18, NOW);
  const open = notDoneOf('request-18-a', commit);
  control('request-18-a', 'finished');
  start('request-18-b', 25, 18, NOW + 20); done('request-18-b', NOW + 30, { knownDefects: [{ id: 'F1' }] });
  control('request-18-b', 'finished');
  start('request-18-c', 26, 18, NOW + 20); done('request-18-c', NOW + 30);
  assert.deepEqual(twins(open), [['request-18-c', false]], 'a published head has not landed, and one with known defects never counts');
  assert.equal(settleByTwin(store, { number: open, ...doneTwins(store, open)[0], now: NOW + 60 }), false);
  control('request-18-c', 'cancelled');
  store.journal('request-18-c', 'merged', { task: 'DEVELOP', sha: 'b'.repeat(40) }, NOW + 55);
  assert.deepEqual(twins(open), [['request-18-c', false]], 'another head merged is not this one');
  store.journal('request-18-c', 'merged', { task: 'DEVELOP', sha: head }, NOW + 56);
  assert.deepEqual(twins(open), [['request-18-c', true]], 'a recorded merge of the verified head stays, whatever became of the campaign');
});
