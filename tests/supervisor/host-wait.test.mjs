// aiworks#151: a step spent four paid implement runs on `connect ETIMEDOUT` to the LAN check service its packet required
// (the service's address had changed), each counted as no progress. A proven unreachable required test host is now an
// external wait: no run starts until the host answers, and runs that end this way stay bounded.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Controller, NO_PROGRESS_LIMIT } from '../../src/supervisor/controller.mjs';
import { HOST_RECHECK_MS, HOST_WAIT_LIMIT_MS, hostWaitOf, probeHost, requiredHosts, unreachableClaims } from '../../src/supervisor/host-wait.mjs';
import { declaration } from './helpers.mjs';

const decl = declaration({ tasks: [declaration().tasks[0]], limits: { maxWorkerRuns: null, maxRetriesPerTask: null, maxRepairRounds: null } });
const config = { retryBackoffMs: [1000, 5000], checkServices: [{ name: 'lan-checks', kind: 'remote-gate-http', baseUrl: 'https://checks.example.test:8443',
  caFile: 'C:/example/ca.pem', projects: { 'example-org/sampleapp': { projectId: 'sampleapp', profile: 'full' } } }] };
const lacked = (summary) => ({ class: 'result', value: { result: 'evidence-unavailable', summary } });
const down = lacked('Committed, but the required run on the check service failed: connect ETIMEDOUT checks.example.test:8443.');
const failing = (code) => () => ({ health: async () => { throw Object.assign(new Error(`connect ${code}`), { code }); } });
const settle = () => new Promise((done) => setImmediate(done));

function controller(answer) {
  const tasks = new Map();
  const events = [];
  const store = { get: () => null, all: (sql) => (sql.includes('FROM events') ? events.splice(0) : []), run: () => ({ changes: 1 }), openOperations: () => [], journal: () => {}, campaign: () => ({ id: 'c', declaration: decl, runs_used: 0 }), tasks: () => [...tasks.values()],
    task: (_c, id) => tasks.get(id), patch: (_t, key, _v, change) => tasks.set(key.task_id, { ...tasks.get(key.task_id), ...change }) };
  let clock = 1_000_000;
  const ctl = Object.assign(Object.create(Controller.prototype), { config, store, dataDir: 'C:/example', log: () => {}, now: () => clock,
    hostHolds: new Map(), hostAsks: new Map(), hostProbes: new Map(), probeHost: (service) => probeHost(service, { client: answer.client }),
    brokeredAttempts: () => [], fenced: (_ctx, fn) => fn(), sched: true, repairUnread: new Map(), accountHoldUntil: () => 0 });
  // The tasks the dispatch pass would start a paid run for now.
  const dispatched = async () => { ctl.candidates = []; await ctl.schedule({ id: 'c' }); return ctl.candidates.map((item) => item.taskId); };
  const recheck = (payload) => { events.push({ seq: 1, kind: 'recheck', payload }); ctl.processEvents({ id: 'c' }); };
  return { ctl, tasks, dispatched, recheck, advance: (ms) => { clock += ms; } };
}

test('a proven unreachable required test host waits without paid runs, and runs that end on it stay bounded', async () => {
  const services = requiredHosts(config, decl.target.repository);
  // Only a network error naming a configured host qualifies; any other evidence-unavailable keeps its no-progress count.
  assert.deepEqual(unreachableClaims('The tests need the check service, which I could not use.', services), []);
  assert.deepEqual(unreachableClaims('connect ETIMEDOUT 192.0.2.7:8443', services), [], 'a host no service of this repository names');
  assert.equal(await probeHost(services[0], { client: () => ({ health: async () => { throw Object.assign(new Error('HTTP 503'), { status: 503 }); } }) }), 'not-ok',
    'a host that answers, even with an error, is reachable');

  // The supervisor's own probe decides: a host that answers leaves the result an ordinary evidence-unavailable attempt.
  const op = { id: 'c.T1.implement.1', kind: 'implement', task_id: 'T1', executor_kind: 'claude-cli' };
  const up = controller({ client: () => ({ health: async () => ({ status: 'ok' }) }) });
  assert.equal(up.ctl.hostProof({ id: 'c' }, op, down), undefined, 'held until the probe answers');
  await settle();
  assert.equal(up.ctl.hostProof({ id: 'c' }, op, down), null, 'the host answered: no proof');

  const { ctl, tasks, dispatched, recheck, advance } = controller({ client: failing('ETIMEDOUT') });
  assert.equal(ctl.hostProof({ id: 'c' }, op, down), undefined);
  await settle();
  const proof = ctl.hostProof({ id: 'c' }, op, down);
  assert.deepEqual(proof, { service: 'lan-checks', host: 'checks.example.test:8443', code: 'ETIMEDOUT' });

  let task = { task_id: 'T1', state: 'pending', failures: {}, version: 1 };
  task = { ...task, ...ctl.transition({ id: 'c' }, task, op, { ...down, hostUnreachable: proof }, decl, ctl.now()) };
  assert.ok(hostWaitOf(task), 'the step waits for the host');
  assert.equal(task.failures['evidence-unavailable'], undefined, 'not a no-progress attempt');
  assert.equal(task.blocked, undefined, 'not a stop');

  // While the host stays down, rechecks only move the next probe: no run becomes due, however long it lasts.
  tasks.set('T1', task);
  for (let i = 0; i < 3; i++) {
    advance(HOST_RECHECK_MS);
    ctl.recheckHostWaits({ id: 'c' });
    assert.deepEqual(await dispatched(), [], `recheck ${i + 1}: due and unanswered, and still no paid run`);
    await settle();
    ctl.recheckHostWaits({ id: 'c' });
    assert.ok(hostWaitOf(tasks.get('T1')), `recheck ${i + 1}: still waiting`);
    assert.ok(tasks.get('T1').retry_at > ctl.now(), `recheck ${i + 1}: the next probe, not a run, is scheduled`);
  }
  // Only an ok health releases it.
  ctl.probeHost = (service) => probeHost(service, { client: () => ({ health: async () => ({ status: 'ok' }) }) });
  advance(HOST_RECHECK_MS);
  ctl.recheckHostWaits({ id: 'c' });
  await settle();
  ctl.recheckHostWaits({ id: 'c' });
  assert.equal(hostWaitOf(tasks.get('T1')), null, 'the host answers');
  assert.deepEqual(await dispatched(), ['T1'], 'one run becomes due');

  // The owner's recheck, of the step or of the campaign, ends a wait: one run, and the count of such runs stays.
  for (const payload of [{ task: 'T1' }, {}]) {
    tasks.set('T1', task);
    recheck(payload);
    assert.deepEqual(await dispatched(), ['T1'], 'a recheck makes one run due');
    assert.equal(tasks.get('T1').failures['host-unreachable'], 1, 'a recheck does not reset the bound on paid runs');
  }

  // A wait never holds the step, its campaign and its files for ever: after a day the host is asked once more, however old
  // the last answer is, and a step whose host is still not ok stops for AW-017 to end, without a run.
  const waiting = () => ({ ...task, retry_at: ctl.now() + HOST_WAIT_LIMIT_MS, failures: { ...task.failures, hostWait: { ...task.failures.hostWait, since: ctl.now() } } });
  tasks.set('T1', waiting());
  let asked = 0;
  ctl.probeHost = async () => { asked++; return 'refused'; };
  advance(HOST_WAIT_LIMIT_MS);
  ctl.recheckHostWaits({ id: 'c' });
  assert.equal(tasks.get('T1').blocked, undefined, 'not ended before the host was asked again');
  await settle();
  ctl.recheckHostWaits({ id: 'c' });
  assert.equal(asked, 1);
  assert.equal(tasks.get('T1').blocked?.class, 'stalled', 'the wait ended');
  assert.deepEqual(await dispatched(), [], 'and bought no run');

  // #159: after a long downtime this computer may not be ready itself, so one not-ok answer does not end the step; the
  // second one, after another restart and a gap as long, does: restarts never put the end off twice.
  tasks.set('T1', waiting());
  for (const [answers, ended] of [[1, false], [2, true]]) {
    advance(3 * HOST_WAIT_LIMIT_MS);
    for (const memory of [ctl.hostHolds, ctl.hostAsks, ctl.hostProbes]) memory.clear();
    ctl.recheckHostWaits({ id: 'c' });
    await settle();
    ctl.recheckHostWaits({ id: 'c' });
    assert.equal(tasks.get('T1').blocked?.class === 'stalled', ended, `${answers} not-ok answer(s) after a gap`);
  }

  // A host that keeps going away cannot buy unbounded paid runs: the step stops at the no-progress limit.
  let again = { task_id: 'T1', state: 'pending', failures: {} };
  for (let i = 1; i <= NO_PROGRESS_LIMIT; i++) {
    again = { ...again, ...ctl.transition({ id: 'c' }, again, op, { ...down, hostUnreachable: proof }, decl, ctl.now()) };
  }
  assert.equal(again.blocked?.class, 'stalled');
  assert.equal(again.retry_at, null, 'no further paid run is scheduled');
  assert.equal(hostWaitOf(again), null);
});
