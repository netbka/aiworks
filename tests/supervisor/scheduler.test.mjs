// RUN5 (ADAPTIVE_SCHEDULER slice S4), the admission rules as functions over a real store: write domains never overlap,
// fair order across projects, fan-out that grows only on useful results while work waited, one wait reason per step and
// the host ceiling; RUN7 (slice S5) adds the host pressure gate. No model, network or GitHub call; nothing is spawned.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { campaignStart } from '../../src/supervisor/api.mjs';
import { RESERVED_START_EVERY, STARVATION_BOUND_MS, WAIT_REASONS, admissionCheck, hostCeiling, orderCandidates, taskRank } from '../../src/supervisor/scheduler.mjs';
import { declaration } from './helpers.mjs';

const commitTask = (id, issue, extra = {}) => ({ id, issue, title: `task ${id}`, deliverable: 'commit', goal: `Produce ${id}.`,
  dependsOn: [], acceptance: [`${id} exists`], references: ['AGENTS.md'], ...extra });

function rig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-scheduler-'));
  const store = new Store(join(dir, 'supervisor.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = Date.now();
  const register = (campaignId, tasks, { projectId = 'sampleapp', limits = {} } = {}) => {
    const d = declaration({ campaignId, tasks, limits });
    const decl = { ...d, target: { ...d.target, projectId } };
    campaignStart(store, decl);
    return decl;
  };
  /** Record an open operation as dispatch would, `ago` ms before the rig's clock. */
  const open = (campaignId, taskId, kind = 'implement', ago = 0) => {
    const at = clock - ago, seq = store.all('SELECT id FROM operations WHERE campaign_id = ? AND task_id = ?', campaignId, taskId).length + 1;
    const id = `${campaignId}.${taskId}.${kind}.${seq}`;
    store.run(`INSERT INTO operations (id, campaign_id, task_id, kind, seq, idempotency_key, lease_generation, state, session_id, run_dir,
      workspace, packet, packet_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 'dispatched', ?, ?, ?, '{}', 'd', ?, ?)`,
    id, campaignId, taskId, kind, seq, id, `s-${id}`, `r-${id}`, `w-${id}`, at, at);
    return id;
  };
  const state = (campaignId, taskId, changes) => {
    const task = store.task(campaignId, taskId);
    store.patch('tasks', { campaign_id: campaignId, task_id: taskId }, task.version, changes, clock);
  };
  const candidate = (decl, taskId, kind = 'implement') => ({ campaignId: decl.campaignId, taskId, kind, declaration: decl,
    ord: decl.tasks.findIndex((task) => task.id === taskId), createdAt: store.campaign(decl.campaignId).created_at });
  return { store, register, open, state, candidate, advance: (ms) => { clock += ms; }, now: () => clock };
}

test('admission never admits two overlapping write domains, across campaigns and inside one', (t) => {
  const r = rig(t);
  const a = r.register('camp-a', [commitTask('A1', 1, { writes: ['src/dashboard/'] }), commitTask('A2', 2, { writes: ['src/supervisor/'] })], { limits: { slots: 4 } });
  const b = r.register('camp-b', [commitTask('B1', 3, { writes: ['src/dashboard/public/'] }), commitTask('B2', 4, { writes: ['docs/'] })], { limits: { slots: 4 } });
  const c = r.register('camp-c', [commitTask('C1', 5)], { limits: { slots: 4 } });
  r.store.run("INSERT INTO capacity (scope, id, value, reason, updated_at) VALUES ('campaign', 'camp-a', 4, 'test', 0), ('campaign', 'camp-b', 4, 'test', 0)");
  const ctx = { ceiling: 8 };
  r.open('camp-a', 'A1'); r.state('camp-a', 'A1', { state: 'implementing' });
  const busy = admissionCheck(r.store, r.candidate(b, 'B1'), ctx);
  assert.equal(busy?.reason, 'write-domain', 'src/dashboard/public/ is inside src/dashboard/');
  assert.deepEqual(busy.detail.holders.map((h) => `${h.campaignId}/${h.taskId}:${h.reason}`), ['camp-a/A1:writing']);
  assert.equal(admissionCheck(r.store, r.candidate(b, 'B2'), ctx), null, 'docs/ is disjoint: it may run alongside');
  assert.equal(admissionCheck(r.store, r.candidate(a, 'A2'), ctx), null, 'two independent steps of one campaign overlap');
  assert.equal(admissionCheck(r.store, r.candidate(c, 'C1'), ctx)?.reason, 'write-domain', 'a step without declared writes owns the whole repository');
  assert.equal(admissionCheck(r.store, r.candidate(a, 'A1', 'verify'), ctx)?.reason, 'already-running', 'one open operation per task');
});

test('a busy gate admits only explicitly tool-free report chains without masking another wait', (t) => {
  const r = rig(t);
  const decl = r.register('gate-research', [commitTask('A', 1)]);
  const candidate = r.candidate(decl, 'A', 'verify');
  const inputs = { ceiling: 5, pressure: { signal: 'gates' }, researchDuringGates: true };
  const provider = { kind: 'claude-cli', researchOnly: true };
  decl.executor = { kind: 'cli-chain', providers: [provider, { kind: 'codex-cli', researchOnly: true }] };
  assert.equal(admissionCheck(r.store, candidate, inputs).reason, 'host-pressure');
  decl.tasks[0].deliverable = 'report';
  assert.equal(admissionCheck(r.store, candidate, inputs), null);
  for (const signal of ['heartbeats', 'disk', 'gates-unavailable', 'cpu', 'memory', 'ports', 'docker']) {
    assert.equal(admissionCheck(r.store, candidate, { ...inputs, pressure: { signal } }).reason, 'host-pressure');
  }
  assert.equal(admissionCheck(r.store, candidate, { ...inputs, researchDuringGates: false }).reason, 'host-pressure');
  assert.equal(admissionCheck(r.store, candidate, { ...inputs, accountFull: () => ({ limit: 1 }) }).reason, 'provider-concurrency');
  decl.tasks[0].web = {};
  assert.equal(admissionCheck(r.store, candidate, inputs).reason, 'host-pressure');
  delete decl.tasks[0].web;
  delete provider.researchOnly;
  assert.equal(admissionCheck(r.store, candidate, inputs).reason, 'host-pressure');
});

test('every waiting step has exactly one reason, the first that applies', (t) => {
  const r = rig(t);
  const a = r.register('camp-a', [commitTask('A1', 1, { writes: ['x/'] }), commitTask('A2', 2, { writes: ['x/y/'] })]);
  r.open('camp-a', 'A1'); r.state('camp-a', 'A1', { state: 'implementing' });
  // A2 is refused by fan-out (one slot), host capacity (ceiling 1), pressure, its domain and a cooling provider at once:
  const all = { ceiling: 1, pressure: { memory: 'low' }, providerWaiting: () => true };
  const reason = admissionCheck(r.store, r.candidate(a, 'A2'), all);
  assert.equal(reason.reason, 'campaign-fanout');
  assert.ok(WAIT_REASONS.includes(reason.reason));
  r.store.run("INSERT INTO capacity (scope, id, value, reason, updated_at) VALUES ('campaign', 'camp-a', 4, 'test', 0)");
  assert.equal(admissionCheck(r.store, r.candidate(a, 'A2'), { ...all, ceiling: 1 }).reason, 'campaign-fanout', 'slots 1 bounds the learned value');
  const wide = r.register('wide', [commitTask('W1', 3, { writes: ['w/'] }), commitTask('W2', 4, { writes: ['w/z/'] })], { limits: { slots: 4 } });
  r.store.run("INSERT INTO capacity (scope, id, value, reason, updated_at) VALUES ('campaign', 'wide', 4, 'test', 0)");
  r.open('wide', 'W1'); r.state('wide', 'W1', { state: 'implementing' });
  assert.equal(admissionCheck(r.store, r.candidate(wide, 'W2'), all).reason, 'host-capacity');
  assert.equal(admissionCheck(r.store, r.candidate(wide, 'W2'), { ...all, ceiling: 8 }).reason, 'host-pressure');
  assert.equal(admissionCheck(r.store, r.candidate(wide, 'W2'), { ...all, ceiling: 8, pressure: null }).reason, 'write-domain');
  const free = r.register('free', [commitTask('F1', 5, { writes: ['f/'] })], { projectId: 'other' });
  assert.equal(admissionCheck(r.store, r.candidate(free, 'F1'), { ...all, ceiling: 8, pressure: null }).reason, 'provider-cooldown');
  assert.equal(admissionCheck(r.store, r.candidate(free, 'F1'), { ceiling: 8 }), null);
});

test('the host ceiling is the configured number or a quarter of the cores, between one and four', () => {
  assert.equal(hostCeiling({ scheduler: { maxWorkers: 6 } }), 6);
  assert.equal(hostCeiling({ scheduler: { maxWorkers: 0 } }, 20), 4, 'an invalid value falls back to the default');
  assert.equal(hostCeiling({}, 2), 1);
  assert.equal(hostCeiling({}, 8), 2);
  assert.equal(hostCeiling({}, 64), 4);
});

// ---- RUN7 (ADAPTIVE_SCHEDULER slice S5): host pressure stops new admission; running work continues. The host is a
// synthetic os/fs; host.mjs and hostPressure are imported per test, so each test fails on its own where they are absent.

const GiB = 1024 ** 3;
/** A synthetic host: memory, CPU times and free disk the test sets; nothing reads the real machine. */
function fakeHost({ total = 32 * GiB } = {}) {
  const h = { free: 16 * GiB, busy: 0, idle: 0, disk: { 'W:/worktrees': 100 * GiB } };
  h.os = { freemem: () => h.free, totalmem: () => total, cpus: () => [{ times: { user: h.busy, nice: 0, sys: 0, idle: h.idle, irq: 0 } }] };
  h.fs = { statfsSync: (volume) => {
    if (!(volume in h.disk)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { bavail: h.disk[volume] / 4096, bsize: 4096 };
  } };
  return h;
}

test('host pressure stops new admission and leaves running work alone', async (t) => {
  const { createHostSampler } = await import('../../src/supervisor/host.mjs');
  const { hostPressure } = await import('../../src/supervisor/scheduler.mjs');
  const r = rig(t);
  const one = r.register('one', [commitTask('A', 1, { writes: ['a/'] })]);
  const two = r.register('two', [commitTask('B', 2, { writes: ['b/'] })], { projectId: 'other' });
  const running = r.open('one', 'A'); r.state('one', 'A', { state: 'implementing' });
  const before = r.store.get('SELECT * FROM operations WHERE id = ?', running);
  const h = fakeHost();
  const floor = { minFreeMemoryBytes: 3 * GiB }; // the memory floor is off by default, so this host sets one
  const sampler = createHostSampler({ os: h.os, fs: h.fs, volumes: ['W:/worktrees'], thresholds: floor });
  const pass = () => {
    const pressure = hostPressure(r.store, sampler, r.now());
    r.advance(5000);
    return admissionCheck(r.store, r.candidate(two, 'B'), { ceiling: 4, pressure });
  };
  assert.equal(pass(), null, 'a calm host admits B');

  h.free = 2 * GiB; // below the 3 GiB floor
  const refused = pass();
  assert.equal(refused?.reason, 'host-pressure', 'an injected low-memory sample refuses new admission');
  assert.equal(refused.detail.signal, 'memory');
  assert.equal(pass()?.reason, 'host-pressure', 'and keeps refusing while it lasts');
  assert.deepEqual(r.store.get('SELECT * FROM operations WHERE id = ?', running), before, 'the running operation is untouched');
  assert.deepEqual(r.store.all("SELECT task_id, state FROM operations WHERE state IN ('recorded', 'dispatched')"), [{ task_id: 'A', state: 'dispatched' }]);
  assert.equal(r.store.task('one', 'A').state, 'implementing');
  assert.equal(admissionCheck(r.store, r.candidate(one, 'A'), { ceiling: 4, pressure: refused.detail })?.reason, 'already-running',
    'a running step keeps its own reason; pressure never reclassifies it');

  h.free = 16 * GiB;
  assert.equal(pass(), null, 'admission resumes when the pressure clears');
  const journal = r.store.all("SELECT campaign_id, kind, detail FROM journal WHERE kind LIKE 'host-pressure%' ORDER BY seq");
  assert.deepEqual(journal.map((row) => row.kind), ['host-pressure', 'host-pressure-cleared'], 'journalled once per episode, and its end once');
  assert.equal(journal[0].campaign_id, null, 'a host fact, not one campaign\'s');
  assert.equal(journal[0].detail.signal, 'memory');
  assert.equal(journal[1].detail.signal, 'memory');

  // A second episode, seen by two controllers on one store: each samples, the episode is journalled once.
  h.free = 1 * GiB;
  const other = createHostSampler({ os: h.os, fs: h.fs, volumes: ['W:/worktrees'], thresholds: floor });
  assert.equal(pass()?.reason, 'host-pressure');
  assert.equal(hostPressure(r.store, other, r.now())?.signal, 'memory');
  assert.equal(r.store.all("SELECT kind FROM journal WHERE kind = 'host-pressure'").length, 2, 'two episodes, two entries');
});

// AW-027. Steps are started one at a time, as admission does: order the waiting candidates, take the first, record its
// operation. `stream` names candidates that never run out (each start is offered again); `age` moves the clock of the
// order forward, so every campaign has waited that long.
function startInOrder(r, candidates, count, { config = null, age = 0, stream = () => false } = {}) {
  const waiting = [...candidates], starts = [];
  while (starts.length < count && waiting.length) {
    r.advance(1_000);
    const [next] = orderCandidates(r.store, waiting, config, r.now() + age);
    r.open(next.campaignId, next.taskId);
    starts.push(next);
    if (!stream(next)) waiting.splice(waiting.indexOf(next), 1);
  }
  return starts;
}

test('inside a project development and transfers start first, projects keep their turns, and a step that waited is never starved', (t) => {
  const projectOf = (c) => c.declaration.target.projectId;
  const backlog = (r) => {
    let issue = 100;
    const one = (campaignId, taskId, projectId) => r.candidate(r.register(campaignId, [commitTask(taskId, issue++)], { projectId }), taskId);
    // Each project was served before, at a different time, so the project order is decided by the rows alone.
    one('wiki-seed', 'DEVELOP', 'wiki'); r.open('wiki-seed', 'DEVELOP', 'implement', 600_000);
    one('other-seed', 'ANALYZE', 'other'); r.open('other-seed', 'ANALYZE', 'implement', 1_200_000);
    return [one('wiki-an-1', 'ANALYZE', 'wiki'), one('wiki-rc-1', 'RECHECK', 'wiki'), one('wiki-dev-1', 'DEVELOP', 'wiki'), one('wiki-an-2', 'ANALYZE', 'wiki'),
      one('wiki-tr-1', 'TRANSFER_TEST', 'wiki'), one('wiki-dev-2', 'DEVELOP', 'wiki'),
      one('other-an-1', 'ANALYZE', 'other'), one('other-an-2', 'ANALYZE', 'other'), one('other-an-3', 'ANALYZE', 'other')];
  };
  const classed = rig(t), plain = rig(t);
  const withClasses = startInOrder(classed, backlog(classed), 9);
  const without = startInOrder(plain, backlog(plain), 9, { config: { scheduler: { taskPriority: false } } });
  assert.deepEqual(withClasses.map(projectOf), without.map(projectOf), 'which project is served next does not depend on the task classes');
  assert.deepEqual(withClasses.map(projectOf).slice(0, 6), ['other', 'wiki', 'other', 'wiki', 'other', 'wiki'], 'the projects take turns');
  assert.deepEqual(withClasses.filter((c) => projectOf(c) === 'wiki').map((c) => taskRank(c.taskId)), [0, 0, 0, 1, 2, 2],
    'development and transfers, then the recheck, then the analyses');
  assert.deepEqual(['constructor', 'toString', '__proto__', 'DEVELOP', undefined].map(taskRank), [0, 0, 0, 0, 0], 'only the listed ids are deferred');

  // Two projects that were never served tie as projects. The class does not decide between them: the project whose
  // campaign is older gets the first start, whatever its step, with the classes on as with them off.
  const fresh2 = rig(t);
  let fresh = 200;
  const never = (campaignId, taskId, projectId, minutesAgo) =>
    ({ ...fresh2.candidate(fresh2.register(campaignId, [commitTask(taskId, fresh++)], { projectId }), taskId), createdAt: fresh2.now() - minutesAgo * 60_000 });
  const tied = [never('new-an', 'ANALYZE', 'newer', 2), never('old-an', 'ANALYZE', 'older', 3), never('new-dev', 'DEVELOP', 'newer', 1)];
  assert.deepEqual(orderCandidates(fresh2.store, tied, null, fresh2.now()).map((c) => c.campaignId), ['old-an', 'new-dev', 'new-an'],
    'the older project first, although its step is an analysis; inside the other one development before the analysis');
  assert.equal(orderCandidates(fresh2.store, tied, { scheduler: { taskPriority: false } }, fresh2.now())[0].campaignId, 'old-an', 'the same project with the classes off');

  // Development never runs out. Analyses that have not waited long stay behind it; once they have waited past the bound,
  // each gets a start, one in every RESERVED_START_EVERY, and development keeps the others.
  const r = rig(t);
  let issue = 300;
  const one = (campaignId, taskId) => r.candidate(r.register(campaignId, [commitTask(taskId, issue++)], { projectId: 'wiki' }), taskId);
  const queue = [one('an-1', 'ANALYZE'), one('an-2', 'ANALYZE'), one('dev-1', 'DEVELOP'), one('dev-2', 'DEVELOP')];
  const development = (c) => c.taskId === 'DEVELOP';
  const early = startInOrder(r, queue, 2 * RESERVED_START_EVERY, { stream: development });
  assert.ok(early.every(development), 'nothing has waited past the bound: development first');
  const waited = startInOrder(r, queue, 2 * RESERVED_START_EVERY, { stream: development, age: STARVATION_BOUND_MS });
  const analyses = waited.map((c, index) => (development(c) ? -1 : index)).filter((index) => index >= 0);
  assert.equal(analyses.length, 2, 'both analyses started');
  assert.ok(analyses[1] - analyses[0] >= RESERVED_START_EVERY, 'and they did not take the starts of development');

  // The same one class down: rechecks that never run out do not starve an analysis that waited.
  const s = rig(t);
  const step = (campaignId, taskId) => s.candidate(s.register(campaignId, [commitTask(taskId, issue++)], { projectId: 'wiki' }), taskId);
  const recheck = (c) => c.taskId === 'RECHECK';
  const lower = [step('an-3', 'ANALYZE'), step('rc-1', 'RECHECK'), step('rc-2', 'RECHECK')];
  assert.ok(startInOrder(s, lower, RESERVED_START_EVERY, { stream: recheck }).every(recheck), 'nothing has waited past the bound: rechecks first');
  const [next] = startInOrder(s, lower, 1, { stream: recheck, age: STARVATION_BOUND_MS });
  assert.equal(next.taskId, 'ANALYZE', 'the analysis that waited takes the next start although rechecks keep arriving');
});
