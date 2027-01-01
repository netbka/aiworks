// RUN4 (ADAPTIVE_SCHEDULER slice S3, aiworks#5 scope B): commit tasks may declare `writes`; a task without it owns the whole
// repository; who holds a domain is derived from rows across campaigns until the change is integrated; a commit that
// changes paths outside its plan goes to the verifier, and only a secret-like or forbidden path is a boundary violation
// (AW-013); `limits.slots` accepts 1..8 and "auto". Admission by
// domain is the scheduler's (RUN5): nothing here changes what the one-slot controller dispatches. Workers are played
// through applyOutcome; no model, network or GitHub call.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { campaignPause, campaignStart } from '../../src/supervisor/api.mjs';
import { scopeDigest, validateDeclaration } from '../../src/supervisor/campaign.mjs';
import { Controller } from '../../src/supervisor/controller.mjs';
import { admissionCheck } from '../../src/supervisor/scheduler.mjs';
import { domainHolders, domainOf, domainsOverlap, outsideWrites, pathsOutside } from '../../src/supervisor/work-ownership.mjs';
import { recordMainCommit } from '../../src/supervisor/self-hosting.mjs';
import { ROOT, declaration, environment } from './helpers.mjs';

const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const commitTask = (id, issue, extra = {}) => ({ id, issue, title: `task ${id}`, deliverable: 'commit', goal: `Produce ${id}.`,
  dependsOn: [], acceptance: [`${id} exists`], references: ['AGENTS.md'], ...extra });

test('writes and slots validate; declarations without them keep their digests', () => {
  const d = declaration({ tasks: [commitTask('T1', 901, { writes: ['src/dashboard/', 'docs/SUPERVISOR.md', 'resource:port-4319'] })] });
  validateDeclaration(d);
  for (const slots of [1, 2, 8, 'auto']) validateDeclaration({ ...d, limits: { ...d.limits, slots } });
  for (const slots of [0, 9, 1.5, 'many']) assert.throws(() => validateDeclaration({ ...d, limits: { ...d.limits, slots } }), /limits.slots/);
  for (const writes of [[], ['/abs/path'], ['../up'], ['a/../b'], ['C:/x'], ['resource:UPPER'], ['dup/', 'DUP/'], 'src/']) {
    assert.throws(() => validateDeclaration(declaration({ tasks: [commitTask('T1', 902, { writes })] })), /writes must be/, JSON.stringify(writes));
  }
  const report = { ...commitTask('R1', 903, { writes: ['docs/'] }), deliverable: 'report' };
  assert.throws(() => validateDeclaration(declaration({ tasks: [report] })), /writes must be/, 'reports write nothing');
  // An absent list changes no digest: every committed declaration still validates and digests as its canonical JSON says.
  const plain = declaration();
  assert.equal(scopeDigest(plain), scopeDigest({ ...plain, tasks: plain.tasks.map((task) => ({ ...task, writes: undefined })) }));
  for (const name of readdirSync(join(ROOT, 'tests/fixtures/campaigns')).filter((file) => file.endsWith('.json'))) {
    validateDeclaration(JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/campaigns', name), 'utf8')));
  }
});

test('domains overlap by repository, workKey, path prefix (case folded) or resource; reports hold none', () => {
  const decl = (repository, tasks) => ({ ...declaration({ tasks }), target: { ...declaration().target, repository } });
  const dom = (task, repository = 'example-org/sampleapp') => domainOf(decl(repository, [task]), task);
  const a = dom(commitTask('A', 1, { writes: ['src/dashboard/'] }));
  assert.equal(domainOf(decl('example-org/sampleapp', []), { ...commitTask('R', 1), deliverable: 'report' }), null);
  assert.ok(domainsOverlap(a, dom(commitTask('B', 2, { writes: ['SRC/Dashboard/server.mjs'] }))), 'prefix, case folded');
  assert.ok(!domainsOverlap(a, dom(commitTask('C', 3, { writes: ['src/supervisor/'] }))), 'disjoint prefixes');
  assert.ok(domainsOverlap(a, dom(commitTask('D', 4))), 'a task without writes owns the whole repository');
  assert.ok(!domainsOverlap(a, dom(commitTask('E', 5), 'example-org/aiworks')), 'different repositories never conflict');
  assert.ok(domainsOverlap(dom(commitTask('F', 6, { writes: ['resource:port-4319'] })), dom(commitTask('G', 7, { writes: ['resource:port-4319'] }))));
  assert.ok(domainsOverlap(dom(commitTask('H', 8, { writes: ['a/'], workKey: 'repair-x' })), dom(commitTask('I', 9, { writes: ['b/'], workKey: 'repair-x' }))), 'a shared workKey always conflicts');
  assert.deepEqual(pathsOutside(a, ['src/dashboard/server.mjs', 'src/Dashboard/public/x.js', 'src/supervisor/api.mjs']), ['src/supervisor/api.mjs']);
  assert.deepEqual(pathsOutside(dom(commitTask('W', 10)), ['anything']), [], 'a whole-repository domain has no outside');
  // A declared entry covers itself and what is below it, never a sibling that merely starts with the same letters.
  const file = dom(commitTask('J', 11, { writes: ['docs/SUPERVISOR.md', 'src/a'] }));
  assert.deepEqual(pathsOutside(file, ['docs/supervisor.md', 'src/a/x.js', 'docs/SUPERVISOR.md.bak', 'src/ab.js']),
    ['docs/SUPERVISOR.md.bak', 'src/ab.js']);
  assert.ok(!domainsOverlap(file, dom(commitTask('K', 12, { writes: ['src/ab/', 'docs/SUPERVISOR.mdx'] }))), 'a shared leading string is not overlap');
  assert.ok(domainsOverlap(file, dom(commitTask('L', 13, { writes: ['src/a/b/'] }))), 'a directory below a declared entry overlaps it');
});

test('who holds a domain follows the holder table, across campaigns, until integration', (t) => {
  const env = environment();
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  t.after(() => { store.close(); env.cleanup(); });
  const other = (id, writes) => declaration({ campaignId: id, tasks: [commitTask('X', 910, { writes, goal: `Produce X in ${id}.` })] });
  const mine = declaration({ campaignId: 'mine', tasks: [commitTask('M', 911, { writes: ['src/a/'] })] });
  campaignStart(store, mine);
  const candidate = { campaignId: 'mine', taskId: 'M', domain: domainOf(mine, mine.tasks[0]) };
  const setTask = (id, changes) => {
    const task = store.task(id, 'X');
    store.patch('tasks', { campaign_id: id, task_id: 'X' }, task.version, changes, Date.now());
  };
  const holders = (integrated = () => false) => domainHolders(store, candidate, { integrated }).map((h) => `${h.campaignId}:${h.reason}`);

  campaignStart(store, other('c1', ['src/a/b.js']));
  assert.deepEqual(holders(), [], 'a pending task with nothing open holds nothing');
  const now = Date.now();
  store.run(`INSERT INTO operations (id, campaign_id, task_id, kind, seq, idempotency_key, lease_generation, state, session_id, run_dir,
    workspace, packet, packet_digest, created_at, updated_at) VALUES ('c1.X.implement.1', 'c1', 'X', 'implement', 1, 'c1.X.implement.1', 1,
    'dispatched', 's', 'r', 'w', '{}', 'd', ?, ?)`, now, now);
  setTask('c1', { state: 'implementing' });
  assert.deepEqual(holders(), ['c1:writing'], 'an open implement operation writes');
  store.run("UPDATE operations SET state = 'finished' WHERE id = 'c1.X.implement.1'");
  for (const state of ['implemented', 'verifying', 'verified']) {
    setTask('c1', { state });
    assert.deepEqual(holders(), ['c1:unintegrated'], `${state} is not integrated yet`);
  }
  setTask('c1', { state: 'done', verified_sha: 'a'.repeat(40), pr_url: 'https://github.com/example-org/sampleapp/pull/1' });
  assert.deepEqual(holders(), ['c1:published-unmerged'], 'published but unmerged keeps its domain');
  assert.deepEqual(holders(() => true), [], 'released once integrated');

  campaignPause(store, 'c1', 'owner pause', Date.now());
  setTask('c1', { state: 'verified' });
  assert.deepEqual(holders(), ['c1:unintegrated'], 'pausing does not release ownership');
  setTask('c1', { state: 'done' });
  const c1 = store.campaign('c1');
  store.patch('campaigns', { id: 'c1' }, c1.version, { control: 'finished' }, Date.now());
  assert.deepEqual(holders(), ['c1:published-unmerged'], 'a finished campaign still holds its unmerged PR');

  campaignStart(store, other('c2', ['src/z/']));
  setTask('c2', { state: 'verified' });
  campaignStart(store, { ...other('c3', undefined), target: { ...declaration().target, repository: 'example-org/aiworks' } });
  setTask('c3', { state: 'verified' });
  assert.deepEqual(holders(), ['c1:published-unmerged'], 'disjoint paths and other repositories never hold it');
  campaignStart(store, other('c4', undefined));
  setTask('c4', { state: 'implemented' });
  assert.deepEqual(holders(), ['c1:published-unmerged', 'c4:unintegrated'], 'a task without writes owns the whole repository');

  // A cancelled campaign releases its unpublished work, but a run that is still open keeps writing until it is settled.
  campaignStart(store, other('c5', ['src/']));
  setTask('c5', { state: 'implementing' });
  store.run(`INSERT INTO operations (id, campaign_id, task_id, kind, seq, idempotency_key, lease_generation, state, session_id, run_dir,
    workspace, packet, packet_digest, created_at, updated_at) VALUES ('c5.X.implement.1', 'c5', 'X', 'implement', 1, 'c5.X.implement.1', 1,
    'recorded', 's', 'r', 'w', '{}', 'd', ?, ?)`, now, now);
  const c5 = store.campaign('c5');
  store.patch('campaigns', { id: 'c5' }, c5.version, { control: 'cancelled' }, Date.now());
  assert.deepEqual(holders(), ['c1:published-unmerged', 'c4:unintegrated', 'c5:writing'], 'an open run holds its domain after cancel');
  store.run("UPDATE operations SET state = 'finished' WHERE id = 'c5.X.implement.1'");
  assert.deepEqual(holders(), ['c1:published-unmerged', 'c4:unintegrated'], 'released once the run is settled');
});

test('published but unmerged work keeps its domain until merged', (t) => {
  const env = environment();
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  t.after(() => { store.close(); env.cleanup(); });
  const first = declaration({ campaignId: 'first', tasks: [commitTask('X', 930, { writes: ['src/a/'] })] });
  const second = declaration({ campaignId: 'second', tasks: [commitTask('Y', 931, { writes: ['src/a/b/'] })] });
  campaignStart(store, first);
  campaignStart(store, second);
  // The first task's verified commit, published on its own branch of a disposable origin and not yet in main.
  git(env.repo, 'checkout', '-qb', 'campaign/first/X');
  mkdirSync(join(env.repo, 'src', 'a'), { recursive: true });
  writeFileSync(join(env.repo, 'src', 'a', 'one.txt'), 'one\n');
  git(env.repo, 'add', '-A'); git(env.repo, 'commit', '-qm', 'first X');
  const verified = git(env.repo, 'rev-parse', 'HEAD');
  git(env.repo, 'push', '-q', 'origin', 'campaign/first/X');
  git(env.repo, 'checkout', '-q', 'main');
  const task = store.task('first', 'X');
  store.patch('tasks', { campaign_id: 'first', task_id: 'X' }, task.version,
    { state: 'done', verified_sha: verified, pr_url: 'https://github.com/example-org/sampleapp/pull/7' }, Date.now());
  // Integrated means: the verified SHA is in the fetched base branch, read from an explicit ref as the controller does.
  const integrated = (campaignId, row) => {
    git(env.repo, 'fetch', '-q', 'origin', '+refs/heads/main:refs/aiworks/base/main');
    return spawnSync('git', ['merge-base', '--is-ancestor', row.verified_sha, 'refs/aiworks/base/main'], { cwd: env.repo, windowsHide: true }).status === 0;
  };
  const candidate = { campaignId: 'second', taskId: 'Y', domain: domainOf(second, second.tasks[0]) };
  assert.deepEqual(domainHolders(store, candidate, { integrated }), [{ campaignId: 'first', taskId: 'X', reason: 'published-unmerged' }],
    'the PR head is not in origin main: the domain stays held');
  const c = store.campaign('first');
  store.patch('campaigns', { id: 'first' }, c.version, { control: 'finished' }, Date.now());
  assert.equal(domainHolders(store, candidate, { integrated }).length, 1, 'finishing the campaign does not release an unmerged PR');
  // The owner merges the PR: main now contains the verified SHA, and the domain is free.
  git(env.repo, 'merge', '-q', '--no-ff', '-m', 'Merge first X', 'campaign/first/X');
  git(env.repo, 'push', '-q', 'origin', 'main');
  assert.deepEqual(domainHolders(store, candidate, { integrated }), [], 'released once the verified SHA is in origin main');
});

test('a head the local merge gate recorded as merged releases its domain after main is re-rooted; an unrecorded head stays held', (t) => {
  const env = environment();
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  t.after(() => { store.close(); env.cleanup(); });
  const config = { ...env.config, scheduler: { enabled: true }, selfHosting: { repository: 'example-org/sampleapp', trustedMain: 'local' } };
  const inputs = new Controller({ store, config, dataDir: env.dataDir, fault: null, sampler: { sample: () => null } }).admissionInputs();
  const mine = declaration({ campaignId: 'mine', tasks: [commitTask('M', 950, { writes: ['src/a/'] })] });
  campaignStart(store, mine);
  const candidate = { campaignId: 'mine', taskId: 'M', domain: domainOf(mine, mine.tasks[0]) };
  for (const [id, sha] of [['merged', 'd'.repeat(40)], ['unrecorded', 'f'.repeat(40)]]) {
    campaignStart(store, declaration({ campaignId: id, tasks: [commitTask('X', 951, { writes: ['src/'], goal: `Produce X in ${id}.` })] }));
    store.patch('tasks', { campaign_id: id, task_id: 'X' }, store.task(id, 'X').version, { state: 'done', verified_sha: sha, pr_url: id === 'merged' ? 'aiworks-work:1' : 'aiworks-work:2' }, Date.now());
    store.patch('campaigns', { id }, store.campaign(id).version, { control: 'finished' }, Date.now());
  }
  // Main re-rooted: the ledger is anchored on today's main, and the gate's merge commit of 'merged' is not on it any more.
  const main = git(env.repo, 'rev-parse', 'main');
  store.run(`INSERT INTO main_ledger (repository, old_tip, new_tip, kind, recorded_at) VALUES ('example-org/sampleapp', NULL, ?, 'anchor', ?)`, main, Date.now());
  assert.equal(recordMainCommit(store, { repository: 'example-org/sampleapp', kind: 'gate-merge', oldTip: main, newTip: 'e'.repeat(40),
    campaignId: 'merged', taskId: 'X', verifiedSha: 'd'.repeat(40), now: Date.now() }).recorded, true);
  assert.deepEqual(domainHolders(store, candidate, inputs).map((h) => `${h.campaignId}:${h.reason}`), ['unrecorded:published-unmerged'],
    'the recorded gate merge counts as integrated; a published head never recorded as merged keeps its domain');

  const remote = new Controller({ store, config: { ...config, selfHosting: { ...config.selfHosting, trustedMain: 'origin' } },
    dataDir: env.dataDir, fault: null, sampler: { sample: () => null } });
  const holds = () => domainHolders(store, candidate, remote.admissionInputs()).map((h) => h.campaignId).sort();
  const receipt = { task: 'X', sha: 'd'.repeat(40), url: 'aiworks-work:1', local: true, mergeCommit: 'e'.repeat(40) };
  store.journal('merged', 'merged', { ...receipt, mergeCommit: 'f'.repeat(40) }, Date.now());
  assert.deepEqual(holds(), ['merged', 'unrecorded'], 'a receipt for a different merge cannot release the hold');
  store.journal('merged', 'merged', receipt, Date.now());
  assert.deepEqual(holds(), ['unrecorded'], 'the matching ledger and journal release the hold after switching to origin');
  assert.equal(remote.inBase(store.campaign('merged').declaration, receipt.sha), false);
});

test('an exact recorded remote merge releases only its historical write hold after restart', (t) => {
  const env = environment(), dbPath = join(env.dataDir, 'supervisor.db');
  let store = new Store(dbPath);
  t.after(() => { store.close(); env.cleanup(); });
  const mine = declaration({ campaignId: 'mine', tasks: [commitTask('M', 960, { writes: ['src/a/'] })] });
  campaignStart(store, mine);
  const candidate = { campaignId: 'mine', taskId: 'M', domain: domainOf(mine, mine.tasks[0]) };
  const head = 'd'.repeat(40), merged = 'e'.repeat(40);
  const cases = ['recorded', 'missing', 'stale-head', 'wrong-task', 'wrong-campaign', 'wrong-pr', 'wrong-repository',
    'local-receipt', 'invalid-merge', 'invalid-head', 'requested-only', 'writing'];
  for (const [index, id] of cases.entries()) {
    const decl = declaration({ campaignId: id, tasks: [commitTask('X', 961 + index, { writes: ['src/'], goal: `Produce X in ${id}.` })] });
    campaignStart(store, decl);
    const url = `https://github.com/example-org/${id === 'wrong-repository' ? 'sample-wiki' : 'sampleapp'}/pull/${index + 1}`;
    const sha = id === 'invalid-head' ? 'unknown' : head;
    store.patch('tasks', { campaign_id: id, task_id: 'X' }, store.task(id, 'X').version,
      { state: 'done', head_sha: sha, verified_sha: sha, pr_url: url }, Date.now());
    store.patch('campaigns', { id }, store.campaign(id).version, { control: 'finished' }, Date.now());
    if (id === 'missing') continue;
    const receipt = { task: id === 'wrong-task' ? 'Y' : 'X', sha: id === 'stale-head' ? 'f'.repeat(40) : sha,
      url: id === 'wrong-pr' ? 'https://github.com/example-org/sampleapp/pull/999' : url,
      mergeCommit: id === 'invalid-merge' ? 'unknown' : merged, requested: true, reconciled: false,
      ...(id === 'local-receipt' ? { local: true } : {}) };
    store.journal(id === 'wrong-campaign' ? 'elsewhere' : id, id === 'requested-only' ? 'merge-requested' : 'merged', receipt, Date.now());
  }
  // Neither the old head nor merge commit is in today's history. No remote response or in-memory merge cache survives.
  git(env.repo, 'update-ref', 'refs/aiworks/base/main', 'main');
  const base = git(env.repo, 'rev-parse', 'refs/aiworks/base/main');
  const now = Date.now();
  store.run(`INSERT INTO operations (id, campaign_id, task_id, kind, seq, idempotency_key, lease_generation, state, session_id, run_dir,
    workspace, packet, packet_digest, created_at, updated_at) VALUES ('writing.X.implement.1', 'writing', 'X', 'implement', 1,
    'writing.X.implement.1', 1, 'dispatched', 's', 'r', 'w', '{}', 'd', ?, ?)`, now, now);
  store.close();
  store = new Store(dbPath);
  const controller = new Controller({ store, config: { ...env.config, scheduler: { enabled: true } }, dataDir: env.dataDir,
    fault: null, sampler: { sample: () => null } });
  const original = store.campaign('recorded').declaration;
  assert.equal(controller.inBase(original, head), false);
  assert.equal(controller.inBase(original, merged), false);
  assert.equal(controller.mergedHeads.size, 0);
  const journalCount = store.get('SELECT COUNT(*) AS n FROM journal').n;
  assert.deepEqual(domainHolders(store, candidate, controller.admissionInputs()).map((holder) => `${holder.campaignId}:${holder.reason}`).sort(),
    cases.filter((id) => id !== 'recorded').map((id) => `${id}:${id === 'writing' ? 'writing' : 'published-unmerged'}`).sort(),
    'only the exact successful remote receipt releases a finished hold; absent, mismatched or requested-only records and open writers keep it');
  assert.equal(controller.inBase(original, head), false, 'releasing ownership does not make the old head an ancestor');
  assert.equal(git(env.repo, 'rev-parse', 'refs/aiworks/base/main'), base, 'the current base never moved');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM journal').n, journalCount, 'reading proof creates no merge or other receipt');
});

/** One registered campaign; the test plays the implementer. */
test('only an explicitly archived, drained publication frees its files and the old PR remains held', (t) => {
  const env = environment(), store = new Store(join(env.dataDir, 'supervisor.db'));
  t.after(() => { store.close(); env.cleanup(); });
  const old = declaration({ campaignId: 'old', tasks: [commitTask('X', 901, { writes: ['src/'] })] });
  const fresh = declaration({ campaignId: 'fresh', tasks: [commitTask('Y', 902, { writes: ['src/a.js'] })] });
  campaignStart(store, old);
  campaignStart(store, fresh);
  const url = 'https://github.com/example-org/sampleapp/pull/42', sha = 'a'.repeat(40);
  const held = { [url]: { archivedHead: sha } };
  const controller = new Controller({ store, dataDir: env.dataDir, fault: null, sampler: { sample: () => null },
    config: { ...env.config, scheduler: { enabled: true }, merges: { delegatedTo: 'supervisor', repositories: ['example-org/sampleapp'], held } } });
  const inputs = controller.admissionInputs();
  const candidate = { declaration: fresh, campaignId: 'fresh', taskId: 'Y', kind: 'implement' };
  const refusal = (heldPulls = inputs.heldPulls) => admissionCheck(store, candidate, { ...inputs, heldPulls, ceiling: 4, accountFull: () => null, providerWaiting: () => false });
  const change = (values) => store.patch('tasks', { campaign_id: 'old', task_id: 'X' }, store.task('old', 'X').version, values, Date.now());
  change({ state: 'done', head_sha: sha, verified_sha: sha, pr_url: url });
  assert.equal(refusal().reason, 'write-domain');
  store.patch('campaigns', { id: 'old' }, store.campaign('old').version, { control: 'finished' }, Date.now());
  assert.equal(refusal({ [url]: 'owner-review' }).reason, 'write-domain');
  assert.equal(refusal({ [url]: { archivedHead: 'b'.repeat(40) } }).reason, 'write-domain');
  assert.equal(refusal({ [url]: { ...held[url], other: true } }).reason, 'write-domain');
  change({ head_sha: 'b'.repeat(40) });
  assert.equal(refusal().reason, 'write-domain');
  change({ head_sha: sha });
  assert.equal(refusal(), null);
  assert.equal(inputs.integrated('old', store.task('old', 'X'), old), false);
  assert.equal(controller.merges.held.has(url), true);
  const now = Date.now();
  store.run(`INSERT INTO operations (id, campaign_id, task_id, kind, seq, idempotency_key, lease_generation, state, session_id, run_dir,
    workspace, packet, packet_digest, created_at, updated_at) VALUES ('old.X.verify.1', 'old', 'X', 'verify', 1,
    'old.X.verify.1', 1, 'dispatched', 's', 'r', 'w', '{}', 'd', ?, ?)`, now, now);
  assert.equal(refusal().reason, 'write-domain');
});

test('a cancelled campaign whose head only the merge gate could integrate releases its domain; open, unresolved and finished work stay held', (t) => {
  const env = environment();
  const dbPath = join(env.dataDir, 'supervisor.db');
  let store = new Store(dbPath);
  t.after(() => { store.close(); env.cleanup(); });
  const github = { ...env.config, scheduler: { enabled: true } };
  const selfHosted = { ...github, selfHosting: { repository: 'example-org/sampleapp', trustedMain: 'local' } };
  const inputs = (config) => new Controller({ store, config, dataDir: env.dataDir, fault: null, sampler: { sample: () => null } }).admissionInputs();
  const other = (id) => declaration({ campaignId: id, tasks: [commitTask('X', 940, { writes: ['src/'], goal: `Produce X in ${id}.` })] });
  const mine = declaration({ campaignId: 'mine', tasks: [commitTask('M', 941, { writes: ['src/a/'] })] });
  campaignStart(store, mine);
  const candidate = { campaignId: 'mine', taskId: 'M', domain: domainOf(mine, mine.tasks[0]) };
  const holders = (config = selfHosted) => domainHolders(store, candidate, inputs(config)).map((h) => `${h.campaignId}:${h.reason}`);
  const set = (id, control, task) => {
    campaignStart(store, other(id));
    const row = store.task(id, 'X');
    store.patch('tasks', { campaign_id: id, task_id: 'X' }, row.version, task, Date.now());
    store.patch('campaigns', { id }, store.campaign(id).version, { control }, Date.now());
  };
  // Verified heads absent from the checkout, as after old history was replaced: none of them can be in the trusted main.
  set('old', 'cancelled', { state: 'done', verified_sha: 'b'.repeat(40), pr_url: 'aiworks-work:7' });
  set('kept', 'finished', { state: 'done', verified_sha: 'c'.repeat(40), pr_url: 'aiworks-work:8' });
  set('live', 'cancel-requested', { state: 'implementing' });
  const now = Date.now();
  store.run(`INSERT INTO operations (id, campaign_id, task_id, kind, seq, idempotency_key, lease_generation, state, session_id, run_dir,
    workspace, packet, packet_digest, created_at, updated_at) VALUES ('live.X.implement.1', 'live', 'X', 'implement', 1, 'live.X.implement.1', 1,
    'dispatched', 's', 'r', 'w', '{}', 'd', ?, ?)`, now, now);

  assert.deepEqual(holders(), ['kept:published-unmerged', 'live:writing'],
    'the cancelled head is released; a finished unmerged head and an unresolved run under cancellation stay held');
  assert.deepEqual(holders(github), ['old:published-unmerged', 'kept:published-unmerged', 'live:writing'],
    'where a pull request could still be merged outside the gate, cancellation keeps its hold');
  assert.equal(store.all("SELECT 1 FROM journal WHERE kind = 'merged'").length, 0, 'no absent head is recorded as merged');

  // The release is derived from rows, so it survives a restart; the settled run then releases its domain too.
  store.run("UPDATE operations SET state = 'abandoned' WHERE id = 'live.X.implement.1'");
  store.patch('campaigns', { id: 'live' }, store.campaign('live').version, { control: 'cancelled' }, Date.now());
  store.close();
  store = new Store(dbPath);
  assert.deepEqual(holders(), ['kept:published-unmerged'], 'after a restart only the finished unmerged head holds the domain');
});

function rig(t, task) {
  const env = environment();
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  t.after(() => { store.close(); env.cleanup(); });
  const decl = declaration({ tasks: [task] });
  campaignStart(store, decl);
  const controller = new Controller({ store, config: env.config, dataDir: env.dataDir, fault: null });
  controller.launch = async () => {};
  const implement = (files) => {
    const op = store.openOperations(decl.campaignId)[0];
    for (const file of files) { mkdirSync(join(op.workspace, file, '..'), { recursive: true }); writeFileSync(join(op.workspace, file), `${file}\n`); }
    git(op.workspace, 'add', '-A'); git(op.workspace, 'commit', '-qm', 'work');
    controller.applyOutcome({ id: decl.campaignId, generation: controller.held.get(decl.campaignId) }, op, { class: 'result',
      receipt: { sessionId: op.session_id }, value: { result: 'resolved', summary: 'done', headSha: git(op.workspace, 'rev-parse', 'HEAD'), report: '# r' } });
    return store.task(decl.campaignId, task.id);
  };
  return { controller, store, campaignId: decl.campaignId, implement, tick: () => controller.tick() };
}

test('extra-file changes reach verification with their paths or an exact diff when the list is long (AW-013)', async (t) => {
  const r = rig(t, commitTask('T1', 920, { writes: ['src/a/', 'docs/naïve/'] }));
  await r.tick();
  const task = r.implement(['src/a/ok.txt', 'docs/naïve/inside name.txt', 'src/b/outside.txt', 'src/ab.txt']);
  assert.equal(task.state, 'implemented', 'not held for the owner');
  assert.equal(task.blocked, null);
  await r.tick();
  const op = r.store.openOperations(r.campaignId)[0];
  assert.equal(op.kind, 'verify');
  const line = op.packet.constraints.find((entry) => entry.startsWith('This head changes files outside the plan:'));
  assert.ok(line, 'the verifier judges the files outside the plan');
  assert.match(line, /^This head changes files outside the plan: (src\/ab\.txt, src\/b\/outside\.txt|src\/b\/outside\.txt, src\/ab\.txt)\./,
    'only the files outside the plan; a sibling sharing leading letters is outside; git must not quote the non-ASCII path');
  const large = rig(t, commitTask('T1', 925, { writes: ['src/a/'] }));
  await large.tick();
  const many = large.implement(Array.from({ length: 20 }, (_, i) => `src/b/${'x'.repeat(90)}-${i}.txt`));
  await large.tick();
  const verification = large.store.openOperations(large.campaignId)[0];
  assert.equal(verification?.kind, 'verify', 'a long list cannot prevent verification from starting');
  assert.ok(verification.packet.constraints.some(entry => entry.includes(many.base_sha) && entry.includes(many.head_sha)),
    'the verifier can enumerate the full diff at the exact revisions');
});

test('a commit that changes a secret-like file or a file the plan forbids is still a boundary violation held for the owner', async (t) => {
  for (const writes of [['src/a/'], undefined]) await t.test(writes ? 'planned files' : 'whole repository', async (t) => {
    const r = rig(t, commitTask('T1', 926, { writes }));
    await r.tick();
    const held = r.implement(['src/a/ok.txt', 'config/.env.local']);
    assert.equal(held.state, 'pending');
    assert.equal(held.blocked?.class, 'B3');
    assert.match(held.blocked.reason, /boundary violation .*secret-like or forbidden files: config\/\.env\.local/);
    assert.equal(held.retry_at, null, 'no timed retry');
    // Never retried: later ticks open no new operation, on this provider or any other, until the owner rechecks.
    await r.tick();
    await r.tick();
    assert.equal(r.store.openOperations(r.campaignId).length, 0);
    assert.equal(r.store.all("SELECT id FROM operations WHERE campaign_id = ? AND kind = 'implement'", r.campaignId).length, 1);
  });
  const decl = { envelope: { denyWrites: ['src/a/locked'] } };
  const domain = domainOf(declaration({ tasks: [commitTask('T2', 927, { writes: ['src/'] })] }), commitTask('T2', 927, { writes: ['src/'] }));
  assert.deepEqual(outsideWrites(decl, domain, ['SRC/A/Locked/x.js', 'docs/x.md']), { forbidden: ['SRC/A/Locked/x.js'], beyond: ['docs/x.md'] },
    'a denied path is forbidden even where a broad plan would cover it');
});

test('a commit inside its declared domain, or a task without writes, is accepted as before', async (t) => {
  const inside = rig(t, commitTask('T1', 921, { writes: ['src/a/'] }));
  await inside.tick();
  assert.equal(inside.implement(['SRC/A/Nested/file.txt']).state, 'implemented', 'case folded, nested');
  const whole = rig(t, commitTask('T1', 922));
  await whole.tick();
  assert.equal(whole.implement(['anywhere/at/all.txt']).state, 'implemented');
});

test('the worker and its verifier are told the declared write domain before it is enforced', async (t) => {
  const r = rig(t, commitTask('T1', 923, { writes: ['src/a/', 'resource:dev-db'] }));
  await r.tick();
  const op = r.store.openOperations(r.campaignId)[0];
  const prompt = readFileSync(join(op.run_dir, 'prompt.txt'), 'utf8');
  assert.ok(prompt.includes('Planned files: src/a/ (resources held: resource:dev-db).'), 'the plan is in the packet constraints');
  const whole = rig(t, commitTask('T1', 924));
  await whole.tick();
  const unrestricted = readFileSync(join(whole.store.openOperations(whole.campaignId)[0].run_dir, 'prompt.txt'), 'utf8');
  assert.doesNotMatch(unrestricted, /Planned files:/, 'a task without writes is unchanged');
});
