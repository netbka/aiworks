// npm run rebuild (src/supervisor/rebuild.mjs) against a synthetic installation: a real store, with Git, deploy.ps1 and
// the scheduled tasks replaced by recorded stand-ins. Disposable processes exercise locking; no live installation is used.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POWERSHELL } from '../../src/supervisor/proc.mjs';
import { campaignCancel, campaignPause, campaignStart } from '../../src/supervisor/api.mjs';
import { canonicalJson } from '../../src/supervisor/campaign.mjs';
import { installationPaths, pauseReason, rebuild, supervisorAmong } from '../../src/supervisor/rebuild.mjs';
import { Store } from '../../src/supervisor/store.mjs';
import { Controller } from '../../src/supervisor/controller.mjs';
import { declaration, SQLITE } from './helpers.mjs';

const skip = SQLITE ? false : 'node:sqlite requires Node >= 22.5';
const TARGET = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });

test('rebuild runs a separate configured source only at its clean trusted revision, including recovery',
  { skip: skip || (process.platform !== 'win32' && 'Windows maintenance command') }, () => {
    const root = mkdtempSync(join(tmpdir(), 'aw-launch-'));
    const source = join(root, 'reviewed source');
    const paths = installationPaths(root);
    const marker = join(root, 'executed');
    const hidden = fileURLToPath(new URL('../../scripts/supervisor/hidden-exec.ps1', import.meta.url));
    const launcher = fileURLToPath(new URL('../../scripts/supervisor/rebuild.mjs', import.meta.url));
    const run = (file, args, cwd = source) => {
      const request = Buffer.from(JSON.stringify({ file, args, cwd, timeoutMs: 30_000 })).toString('base64');
      const out = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', hidden, '-Request', request],
        { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
      assert.equal(out.status, 0, out.stderr);
      return JSON.parse(out.stdout);
    };
    const git = (...args) => { const out = run('git', args); assert.equal(out.exitCode, 0, out.stderr); return out.stdout.trim(); };
    try {
      mkdirSync(join(source, 'scripts/supervisor'), { recursive: true });
      mkdirSync(dirname(paths.cli), { recursive: true });
      mkdirSync(paths.data, { recursive: true });
      writeFileSync(paths.config, JSON.stringify({ selfHosting: { repository: 'example/aiworks', trustedMain: 'local' },
        repositories: { 'example/aiworks': { path: source } } }));
      writeFileSync(join(source, 'scripts/supervisor/rebuild.mjs'),
        `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`);
      git('init', '-q'); git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
      const head = git('rev-parse', 'HEAD');
      writeFileSync(paths.cli, `console.log('${'f'.repeat(40)}');`);
      assert.equal(run(process.execPath, [launcher, '--root', root]).exitCode, 1);
      assert.equal(existsSync(marker), false, 'an untrusted checkout must not execute');
      writeFileSync(paths.cli, `console.log('${head}');`);
      writeFileSync(join(source, 'unreviewed.txt'), 'dirty');
      assert.equal(run(process.execPath, [launcher, '--root', root]).exitCode, 1);
      assert.equal(existsSync(marker), false, 'a dirty checkout must not execute');
      rmSync(join(source, 'unreviewed.txt'));
      const accepted = run(process.execPath, [launcher, '--root', root]);
      assert.equal(accepted.exitCode, 0, accepted.stderr);
      assert.equal(existsSync(marker), true);
      rmSync(marker);
      mkdirSync(paths.dir, { recursive: true });
      writeFileSync(paths.state, JSON.stringify({ phase: 'draining', target: head }));
      writeFileSync(join(source, 'next.txt'), 'later reviewed work');
      git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'next');
      const next = git('rev-parse', 'HEAD');
      git('-C', paths.runtime, 'init', '-q');
      git('-C', paths.runtime, 'fetch', '-q', source, 'HEAD');
      git('checkout', '-q', '--detach', head);
      writeFileSync(paths.cli, `console.log('${next}');`);
      const draining = run(process.execPath, [launcher, '--root', root]);
      assert.equal(draining.exitCode, 0, draining.stderr);
      assert.equal(existsSync(marker), true, 'recovery keeps its trusted ancestor when main advances');
      rmSync(marker);
      writeFileSync(paths.cli, `console.log('${'f'.repeat(40)}');`);
      assert.equal(run(process.execPath, [launcher, '--root', root]).exitCode, 1);
      assert.equal(existsSync(marker), false, 'recovery must not run a source outside current trust');
      writeFileSync(paths.state, JSON.stringify({ phase: 'stopped', target: head }));
      writeFileSync(paths.cli, 'throw new Error("runtime unavailable during recovery");');
      const recovery = run(process.execPath, [launcher, '--root', root]);
      assert.equal(recovery.exitCode, 0, recovery.stderr);
      assert.equal(existsSync(marker), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

function installation() {
  const root = mkdtempSync(join(tmpdir(), 'aiworks-rebuild-'));
  const paths = installationPaths(root);
  mkdirSync(dirname(paths.cli), { recursive: true });
  mkdirSync(paths.data, { recursive: true });
  writeFileSync(paths.cli, '');
  writeFileSync(paths.config, '{}');
  const store = new Store(paths.db);
  const options = { root, source: join(root, 'operator-checkout'), pollMs: 0, startTimeoutMs: 5_000 };
  return { root, paths, store, options, close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

/**
 * Recorded stand-ins for Git, deploy.ps1 and the tasks. A started supervisor takes leases under the runtime's commit,
 * and a stopped one's leases end: a live lease is how the rebuild knows that a supervisor runs.
 * As in the supported layout, the installation root is a separate checkout: only the runtime, a worktree of the canonical
 * repository, has the trusted commits and origin.
 * `runs` says whether a supervisor process runs (scripts/supervisor/rebuild.mjs reads the processes). Left out, the
 * rebuild cannot tell, as where the processes cannot be read. A test that sets `now` on the stand-in moves its leases too.
 */
function services(inst, { git = {}, onDeploy = () => undefined, onSleep = () => {}, comesUp = () => true, runs = undefined } = {}) {
  let runtimeHead = OLD;
  const calls = [];
  const time = () => (api.now ?? Date.now)();
  const api = {
    calls,
    deploys: () => calls.filter((call) => call[0] === 'deploy').map((call) => call[1]),
    exec(file, args, { cwd }) {
      const key = args.join(' ');
      calls.push(['exec', file, key, cwd]);
      if (git[key]) return git[key](cwd);
      if (/^(fetch|cat-file|merge-base|rev-parse --verify)/.test(key) && cwd !== inst.paths.runtime) return { exitCode: 128, stdout: '', stderr: 'not in this repository' };
      if (key === 'rev-parse HEAD') return ok(cwd === inst.paths.runtime ? runtimeHead : TARGET);
      if (key === 'rev-parse --verify --quiet refs/remotes/origin/main^{commit}') return ok(TARGET);
      return ok('');
    },
    maintain(step, params) {
      calls.push(['deploy', step, params]);
      // deploy.ps1 Install-Runtime -Guard: nothing is installed unless the supervisor is stopped, with STOP in place.
      if (step === 'Install' && !existsSync(inst.paths.stop)) {
        return { exitCode: 1, stdout: '', stderr: 'install refused: the supervisor and dashboard must be stopped first (-Step Stop); nothing was changed' };
      }
      const out = onDeploy(step, params) ?? ok('');
      if (out.exitCode !== 0) return out;
      if (step === 'Stop') { writeFileSync(inst.paths.stop, 'stop'); inst.store.run('UPDATE leases SET expires_at = ?', time() - 1); }
      if (step === 'Install') runtimeHead = params.sha;
      if (step === 'Start' && !params.keepStop) {
        rmSync(inst.paths.stop, { force: true });
        // `comesUp` false: the tasks start, but no supervisor takes the campaigns (the environment keeps it from running).
        for (const { id } of comesUp() ? inst.store.all('SELECT id FROM campaigns') : []) {
          inst.store.run('INSERT OR REPLACE INTO leases (campaign_id, instance_id, generation, code_revision, acquired_at, expires_at) VALUES (?, ?, 1, ?, ?, ?)',
            id, 'new-supervisor', runtimeHead, time(), time() + 3_600_000);
        }
      }
      return out;
    },
    dashboardAnswers: () => true,
    processAlive: () => false,
    ...(runs ? { supervisorRunning: () => runs() } : {}),
    sleep: async () => onSleep(),
    log: () => {},
  };
  return api;
}

// Each campaign owns its own two issues, so the work-ownership check admits several.
let issue = 500;
// A registered campaign on a running farm: the supervisor that runs before the rebuild holds its lease.
const register = (store, campaignId) => {
  campaignStart(store, declaration({ campaignId, tasks: ['T1', 'T2'].map((id, index) => ({ id, issue: issue++,
    title: `task ${id}`, deliverable: 'commit', goal: 'Produce an artifact.', dependsOn: index ? ['T1'] : [], acceptance: ['artifact exists'], references: ['AGENTS.md'] })) }));
  store.run('INSERT OR REPLACE INTO leases (campaign_id, instance_id, generation, code_revision, acquired_at, expires_at) VALUES (?, ?, 1, ?, ?, ?)',
    campaignId, 'supervisor-before', OLD, Date.now(), Date.now() + 3_600_000);
};
const openRun = (store, id, campaignId, taskId) => store.insert('operations', { id, campaign_id: campaignId, task_id: taskId, kind: 'implement', seq: 1,
  idempotency_key: id, lease_generation: 1, state: 'dispatched', session_id: id, run_dir: 'synthetic', workspace: 'synthetic', packet: {},
  packet_digest: 'synthetic', created_at: 1, updated_at: 1 });
const finishRun = (store, id) => store.run("UPDATE operations SET state = 'finished', outcome = ? WHERE id = ?", JSON.stringify({ status: 'resolved', id }), id);
const lastPause = (store, id) => store.get("SELECT detail FROM journal WHERE campaign_id = ? AND kind = 'paused' ORDER BY seq DESC LIMIT 1", id)?.detail?.reason;

test('simultaneous stale-lock retries admit one maintainer and recover again after that maintainer crashes', { skip, timeout: 300_000 }, async () => {
  const inst = installation();
  const children = [];
  const launch = (pause) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/rebuild-contender.mjs', import.meta.url)), inst.root, pause],
      { cwd: inst.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const events = [], waiters = [];
    child.on('message', (event) => { if (waiters.length) waiters.shift()(event); else events.push(event); });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.on('error', (error) => { output += error.message; });
    const next = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`contender timed out: ${output}`)), 120_000);
      const done = (event) => { clearTimeout(timer); resolve(event); };
      if (events.length) done(events.shift()); else waiters.push(done);
    });
    const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; };
    const contender = { next, stop };
    children.push(contender);
    return contender;
  };
  try {
    // Obtain a real dead PID instead of assuming a PID is unused on the test machine.
    const dead = spawnSync(process.execPath, ['-e', ''], { cwd: inst.root, windowsHide: true });
    assert.equal(dead.status, 0);
    writeFileSync(inst.paths.lock, JSON.stringify({ owner: 'aiworks rebuild', pid: dead.pid, token: 'crashed' }));
    const first = launch('pause');
    assert.equal((await first.next()).event, 'stale');
    const second = launch('continue');
    const competing = await second.next();
    writeFileSync(join(inst.root, 'continue'), 'go');
    assert.equal((await first.next()).event, 'entered');
    assert.equal(competing.event, 'refused', 'a delayed stale reader must not remove a new maintainer lock');
    assert.equal(competing.code, 'REBUILD_IN_PROGRESS');
    const owned = readFileSync(inst.paths.lock, 'utf8');
    const svc = services(inst);
    await assert.rejects(rebuild(inst.options, svc), { code: 'REBUILD_IN_PROGRESS' });
    assert.deepEqual(svc.calls, [], 'a competing retry must not start preflight or maintenance');
    assert.equal(readFileSync(inst.paths.lock, 'utf8'), owned);
    await first.stop();
    await second.stop();
    register(inst.store, 'alpha');
    const result = await rebuild(inst.options, svc);
    assert.deepEqual(result.resumed, ['alpha']);
    assert.deepEqual(svc.deploys(), ['Stop', 'Install', 'Start']);
    assert.equal(existsSync(inst.paths.lock), false);
  } finally {
    await Promise.all(children.map((child) => child.stop()));
    inst.close();
  }
});

test('an open run finishes and is recorded before the runtime stops, and one admitted at the stop is recorded before anything is replaced', { skip }, async () => {
  const inst = installation();
  try {
    register(inst.store, 'alpha');
    openRun(inst.store, 'run-a', 'alpha', 'T1');
    const open = () => inst.store.all("SELECT id FROM operations WHERE state IN ('recorded', 'dispatched')").map((op) => op.id);
    let stops = 0;
    const svc = services(inst, {
      onSleep: () => {
        // The supervisor is still running while it waits: nothing stopped it under the open run.
        assert.equal(svc.deploys().at(-1) === 'Stop', false);
        for (const id of open()) finishRun(inst.store, id);
      },
      onDeploy: (step) => {
        // An older runtime admits a run between the drained check and STOP: it must be recorded, never replaced under.
        if (step === 'Stop' && ++stops === 1) openRun(inst.store, 'run-b', 'alpha', 'T2');
        if (step === 'Install') assert.deepEqual(open(), []);
      },
    });
    const summary = await rebuild(inst.options, svc);
    assert.deepEqual(svc.deploys(), ['Stop', 'Start', 'Stop', 'Install', 'Start']);
    for (const id of ['run-a', 'run-b']) {
      const op = inst.store.get('SELECT state, outcome FROM operations WHERE id = ?', id);
      assert.equal(op.state, 'finished');
      assert.deepEqual(op.outcome, { status: 'resolved', id });
    }
    assert.deepEqual(summary.resumed, ['alpha']);
    assert.equal(inst.store.campaign('alpha').control, 'registered');
  } finally { inst.close(); }
});

test('earlier pauses, cancellations and STOP stay, and the resumed campaign keeps its exact authority, budget use, retry timers and history', { skip }, async () => {
  const inst = installation();
  try {
    for (const id of ['owner-paused', 'cancelled', 'running']) register(inst.store, id);
    campaignPause(inst.store, 'owner-paused', 'owner reason');
    campaignCancel(inst.store, 'cancelled', 'owner cancel');
    inst.store.run("UPDATE campaigns SET control = 'cancelled' WHERE id = 'cancelled'");
    inst.store.run("UPDATE tasks SET retry_at = 999 WHERE campaign_id = 'cancelled' AND task_id = 'T1'");
    inst.store.run("UPDATE campaigns SET runs_used = 3 WHERE id = 'running'");
    inst.store.run("UPDATE tasks SET attempts = 2, retry_at = 12345, last_error = 'timeout' WHERE campaign_id = 'running' AND task_id = 'T1'");
    inst.store.journal('running', 'task-failed', { task: 'T1' }, 1);
    const before = inst.store.campaign('running');
    const history = inst.store.all('SELECT seq, kind FROM journal ORDER BY seq');
    writeFileSync(inst.paths.stop, 'operator stop');
    // The new version settles a campaign the old one only marked cancelled as soon as it starts, before the comparison.
    const svc = services(inst, { onDeploy: (step) => {
      if (step === 'Start') Controller.prototype.endCancelled.call({ store: inst.store, now: Date.now }, { id: 'cancelled' });
    } });
    const summary = await rebuild(inst.options, svc);

    assert.deepEqual(summary.resumed, ['running']);
    assert.equal(inst.store.task('cancelled', 'T1').state, 'cancelled');
    assert.equal(inst.store.campaign('owner-paused').control, 'paused');
    assert.equal(lastPause(inst.store, 'owner-paused'), 'owner reason');
    assert.equal(inst.store.campaign('cancelled').control, 'cancelled');
    assert.ok(existsSync(inst.paths.stop), 'the operator STOP stays');
    assert.ok(svc.calls.filter((call) => call[1] === 'Start').every((call) => call[2].keepStop === true));
    const after = inst.store.campaign('running');
    assert.equal(after.control, 'registered');
    assert.equal(canonicalJson(after.declaration), canonicalJson(before.declaration));
    assert.deepEqual([after.scope_digest, after.authorization_version, after.runs_used],
      [before.scope_digest, before.authorization_version, 3]);
    const task = inst.store.task('running', 'T1');
    assert.deepEqual([task.attempts, task.retry_at, task.last_error], [2, 12345, 'timeout']);
    assert.deepEqual(inst.store.all('SELECT seq, kind FROM journal WHERE seq <= ? ORDER BY seq', history.at(-1).seq), history);
  } finally { inst.close(); }
});

test('a rebuild that fails after the stop puts the previous runtime back, starts it and resumes its campaigns', { skip }, async () => {
  // Install: the new revision cannot be installed. Start: it is installed but its tasks do not start.
  for (const failing of ['Install', 'Start']) {
    const inst = installation();
    try {
      for (const id of ['alpha', 'owner-paused']) register(inst.store, id);
      campaignPause(inst.store, 'owner-paused', 'owner reason');
      let failed = false;
      const svc = services(inst, { onDeploy: (step, params) => {
        if (step !== failing || failed || params?.sha === OLD) return undefined;
        failed = true;
        return { exitCode: 1, stdout: '', stderr: `${failing} broke` };
      } });
      const error = await rebuild(inst.options, svc).then(() => null, (thrown) => thrown);
      assert.equal(error?.code, `${failing.toUpperCase()}_FAILED`);
      assert.equal(error.restored, true, error.message);
      assert.deepEqual(svc.deploys(), failing === 'Install' ? ['Stop', 'Install', 'Install', 'Start'] : ['Stop', 'Install', 'Start', 'Stop', 'Install', 'Start']);
      assert.equal(svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout, OLD, 'the runtime is the one that ran before');
      assert.ok(!existsSync(inst.paths.stop), 'STOP is gone');
      assert.ok(inst.store.get('SELECT COUNT(*) AS n FROM leases WHERE code_revision = ? AND expires_at > ?', OLD, Date.now()).n > 0, 'the supervisor runs it');
      assert.equal(inst.store.campaign('alpha').control, 'registered', 'the campaign this rebuild paused runs again');
      assert.equal(inst.store.campaign('owner-paused').control, 'paused');
      assert.equal(lastPause(inst.store, 'owner-paused'), 'owner reason');
      assert.ok(!existsSync(inst.paths.state) && !existsSync(inst.paths.lock), 'nothing is left to continue');
      // The next rebuild is a new one and goes through.
      const summary = await rebuild(inst.options, svc);
      assert.deepEqual(summary.resumed, ['alpha']);
      assert.equal(svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout, TARGET);
    } finally { inst.close(); }
  }
});

test('a restore that fails, at whatever step, leaves a state the same command gets out of once the cause is gone', { skip }, async () => {
  // In every case the new runtime does not come up, so the rebuild puts back what ran before, and that fails too:
  //   lease    the tasks start again, but no supervisor takes the campaigns;
  //   Start    starting the tasks fails after STOP was already removed;
  //   Stop     the new runtime cannot be stopped;
  //   Install  the previous revision cannot be installed again.
  // `stop`: whether STOP is in place afterwards, which the error must say truthfully. `again`: what the same command does next.
  const cases = {
    lease: { code: 'SUPERVISOR_NOT_STARTED', first: ['Stop', 'Install', 'Start', 'Stop', 'Install', 'Start'], stop: false, again: ['Stop', 'Install', 'Start'] },
    Start: { code: 'START_FAILED', first: ['Stop', 'Install', 'Start', 'Stop', 'Install', 'Start'], stop: false, again: ['Stop', 'Install', 'Start'] },
    Stop: { code: 'SUPERVISOR_NOT_STARTED', first: ['Stop', 'Install', 'Start', 'Stop'], stop: false, again: ['Start'] },
    Install: { code: 'SUPERVISOR_NOT_STARTED', first: ['Stop', 'Install', 'Start', 'Stop', 'Install'], stop: true, again: ['Install', 'Start'] },
  };
  for (const [cause, expected] of Object.entries(cases)) {
    const inst = installation();
    try {
      register(inst.store, 'alpha');
      let broken = true;
      const refuse = (stderr) => ({ exitCode: 1, stdout: '', stderr });
      const svc = services(inst, { comesUp: () => !broken, onDeploy: (step, params) => {
        if (!broken || step !== cause) return undefined;
        if (step === 'Start') { rmSync(inst.paths.stop, { force: true }); return refuse('the task did not start'); }
        if (step === 'Stop') return svc.deploys().filter((name) => name === 'Stop').length > 1 ? refuse('the task could not be stopped') : undefined;
        return params.sha === OLD ? refuse('npm ci failed') : undefined;
      } });
      const options = { ...inst.options, startTimeoutMs: 40 };
      const error = await rebuild(options, svc).then(() => null, (thrown) => thrown);
      assert.equal(error?.code, expected.code, cause);
      assert.equal(error.restored, false, error.message);
      assert.deepEqual(svc.deploys(), expected.first, cause);
      assert.equal(existsSync(inst.paths.stop), expected.stop, `${cause}: whether STOP is in place`);
      assert.equal(/SUPERVISOR IS STOPPED/.test(error.message), expected.stop, `${cause}: the error says truthfully whether the supervisor is stopped: ${error.message}`);
      assert.equal(inst.store.campaign('alpha').control, 'paused');
      assert.ok(existsSync(inst.paths.state) && !existsSync(inst.paths.lock));

      // The cause is gone; the operator follows the message and runs the same command again.
      broken = false;
      inst.store.journal('alpha', 'after-the-first-backup', {}, Date.now());
      const before = svc.deploys().length;
      const summary = await rebuild(options, svc);
      assert.deepEqual(svc.deploys().slice(before), expected.again, `${cause}: an install only ever follows a stop`);
      assert.equal(svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout, TARGET);
      assert.deepEqual(summary.resumed, ['alpha']);
      assert.equal(inst.store.campaign('alpha').control, 'registered');
      assert.ok(!existsSync(inst.paths.state) && !existsSync(inst.paths.stop));
      // The copy of the store from before the first install survives a run that drains and backs up again.
      const first = join(summary.evidence, 'supervisor.db');
      const marked = (path) => { const copy = new Store(path, { readOnly: true }); try { return copy.get("SELECT COUNT(*) AS n FROM journal WHERE kind = 'after-the-first-backup'").n; } finally { copy.close(); } };
      assert.equal(marked(first), 0, `${cause}: the first backup is the store before anything was installed`);
      if (expected.again[0] === 'Stop') {
        assert.deepEqual([summary.firstBackup, summary.backup], [first, join(summary.evidence, 'supervisor.after-restart.db')], `${cause}: the later copy has its own name`);
        assert.equal(marked(summary.backup), 1);
      } else assert.deepEqual([summary.firstBackup, summary.backup], [undefined, first], `${cause}: no second backup without a second drain`);
    } finally { inst.close(); }
  }
});

test('a run left open with no supervisor is settled by starting the runtime, not waited for until the drain limit', { skip }, async () => {
  // The restore's start fails after the supervisor task had already recorded a run; then no supervisor runs. Nobody can
  // finish that run, so waiting for it proves nothing: the same command starts the runtime, lets it settle the run, and goes on.
  for (const comesBack of [true, false]) {
    const inst = installation();
    try {
      register(inst.store, 'alpha');
      let broken = true, starts = 0, clock = Date.now();
      const supervised = () => inst.store.get('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?', clock).n > 0;
      const svc = services(inst, {
        runs: supervised,
        comesUp: () => !broken && comesBack,
        // Time passes only while the rebuild sleeps. A supervisor that runs settles the open run (controller.mjs reconcile).
        onSleep: () => { clock += 15_000; if (supervised()) finishRun(inst.store, 'left-open'); },
        onDeploy: (step) => {
          if (step !== 'Start' || !broken) return undefined;
          rmSync(inst.paths.stop, { force: true });
          if (++starts === 2) openRun(inst.store, 'left-open', 'alpha', 'T1');
          return { exitCode: 1, stdout: '', stderr: 'the task did not start' };
        },
      });
      svc.now = () => clock;
      const options = { ...inst.options, startTimeoutMs: 40 };
      await assert.rejects(rebuild(options, svc), (error) => error.code === 'START_FAILED' && error.restored === false);
      assert.equal(inst.store.get("SELECT state FROM operations WHERE id = 'left-open'").state, 'dispatched');

      broken = false;
      const before = svc.deploys().length, began = clock;
      if (comesBack) {
        const summary = await rebuild(options, svc);
        assert.deepEqual(svc.deploys().slice(before), ['Start', 'Stop', 'Install', 'Start'], 'the runtime is started to settle the run, then the rebuild goes on');
        assert.equal(inst.store.get("SELECT state FROM operations WHERE id = 'left-open'").state, 'finished');
        assert.deepEqual(summary.resumed, ['alpha']);
        assert.equal(svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout, TARGET);
      } else {
        // Its tasks start, but no supervisor process runs after that: said at once, with nothing resumed behind it.
        const error = await rebuild(options, svc).then(() => null, (thrown) => thrown);
        assert.equal(error?.code, 'SUPERVISOR_NOT_STARTED', error?.message);
        assert.match(error.message, /work is open \(alpha\/T1 implement run\); the supervisor's tasks were started \d+ min ago, but no supervisor process runs.*Nothing was replaced/);
        assert.deepEqual(svc.deploys().slice(before), ['Start']);
        assert.equal(inst.store.campaign('alpha').control, 'paused');
        assert.ok(existsSync(inst.paths.state) && !existsSync(inst.paths.lock));
      }
      assert.ok(clock - began < 10 * 60_000, 'far below the drain limit of four hours');
    } finally { inst.close(); }
  }
});

test('a STOP put in place while the rebuild waits is the operator\'s: the rebuild starts nothing and STOP stays', { skip }, async () => {
  // An operator stops the farm on purpose while the rebuild waits for an open run (or a deploy in another session does).
  //   still open  the supervisor exits with the run unrecorded: the rebuild ends as at the drain limit, within minutes;
  //   recorded    the run was recorded just before: the rebuild goes on and leaves the farm stopped, as it found it.
  for (const stillOpen of [true, false]) {
    const inst = installation();
    try {
      register(inst.store, 'alpha');
      openRun(inst.store, 'held', 'alpha', 'T1');
      let clock = Date.now(), sleeps = 0;
      const began = clock;
      const svc = services(inst, {
        runs: () => !existsSync(inst.paths.stop),
        onSleep: () => {
          clock += 15_000;
          if (++sleeps !== 2) return;
          if (!stillOpen) finishRun(inst.store, 'held');
          // cli.mjs stop writes the time. The supervisor sees STOP, lets go of the campaigns and exits.
          writeFileSync(inst.paths.stop, new Date(clock).toISOString());
          inst.store.run('UPDATE leases SET expires_at = ?', clock);
        },
      });
      svc.now = () => clock;
      const starts = () => svc.calls.filter((call) => call[0] === 'deploy' && call[1] === 'Start').map((call) => call[2].keepStop);
      if (stillOpen) {
        const error = await rebuild(inst.options, svc).then(() => null, (thrown) => thrown);
        assert.equal(error?.code, 'STOPPED_WITH_OPEN_WORK', error?.message);
        assert.match(error.message, /work is open \(alpha\/T1 implement run\) and the farm is stopped on purpose.*started nothing and left STOP where it is.*paused were resumed/);
        assert.deepEqual(svc.deploys(), [], 'no step of deploy.ps1 ran: nothing was started and nothing stopped');
        assert.equal(readFileSync(inst.paths.stop, 'utf8'), new Date(began + 30_000).toISOString(), 'STOP is the operator\'s own, untouched');
        assert.equal(inst.store.get("SELECT state FROM operations WHERE id = 'held'").state, 'dispatched');
        assert.equal(inst.store.campaign('alpha').control, 'registered', 'as at the drain limit: nothing is left paused');
        assert.ok(!existsSync(inst.paths.state) && !existsSync(inst.paths.lock));
        assert.ok(clock - began < 10 * 60_000, 'said within minutes, not at the drain limit of four hours');
      } else {
        const summary = await rebuild(inst.options, svc);
        assert.deepEqual(svc.deploys(), ['Stop', 'Install', 'Start']);
        assert.deepEqual(starts(), [true], 'the start keeps the STOP the operator wrote');
        assert.deepEqual([summary.resumed, summary.stopKept, existsSync(inst.paths.stop)], [['alpha'], true, true]);
        assert.equal(svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout, TARGET);
      }
    } finally { inst.close(); }
  }
});

test('a STOP of the rebuild\'s own that a failed start left in place is not taken for the operator\'s', { skip }, async () => {
  // The install fails, and the start of the restore fails before it removed STOP (the script did not run at all). A
  // run was opened meanwhile. That STOP is this rebuild's: the same command starts the runtime, which settles the run.
  const inst = installation();
  try {
    register(inst.store, 'alpha');
    let broken = true, clock = Date.now();
    const supervised = () => inst.store.get('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?', clock).n > 0;
    const svc = services(inst, {
      runs: supervised,
      onSleep: () => { clock += 15_000; if (supervised()) finishRun(inst.store, 'left-open'); },
      onDeploy: (step, params) => {
        if (!broken || step === 'Stop' || params.sha === OLD) return undefined;
        if (step === 'Start') openRun(inst.store, 'left-open', 'alpha', 'T1');
        return { exitCode: 1, stdout: '', stderr: `${step} did not run` };
      },
    });
    svc.now = () => clock;
    await assert.rejects(rebuild(inst.options, svc), (error) => error.code === 'INSTALL_FAILED' && error.restored === false);
    assert.deepEqual(svc.deploys(), ['Stop', 'Install', 'Install', 'Start']);
    assert.ok(existsSync(inst.paths.stop), 'the failed start left the rebuild\'s STOP in place');
    broken = false;
    const before = svc.deploys().length;
    const summary = await rebuild(inst.options, svc);
    assert.deepEqual(svc.deploys().slice(before), ['Start', 'Stop', 'Install', 'Start']);
    assert.deepEqual([summary.resumed, summary.stopKept, existsSync(inst.paths.stop)], [['alpha'], false, false]);
    assert.equal(inst.store.get("SELECT state FROM operations WHERE id = 'left-open'").state, 'finished');
  } finally { inst.close(); }
});

test('a supervisor that runs but renewed no lease for a long time is waited for: it is not started over and not said to be gone', { skip }, async () => {
  // A step that hangs stops renewing the leases while the process lives, and the run it holds can still finish.
  // `told`: whether the rebuild can read the processes. Where it cannot, it starts the tasks once, which changes nothing
  // for tasks that run, and then waits as well, up to the drain limit.
  for (const told of [true, false]) {
    const inst = installation();
    try {
      register(inst.store, 'alpha');
      openRun(inst.store, 'held', 'alpha', 'T1');
      let clock = Date.now();
      const began = clock;
      inst.store.run('UPDATE leases SET expires_at = ?', clock - 240_000);
      const stopped = () => svc.deploys().includes('Stop');
      const svc = services(inst, {
        ...(told ? { runs: () => true } : {}),
        // The supervisor runs all along: a start of its running tasks brings no new one and no lease.
        comesUp: stopped,
        onSleep: () => {
          clock += 60_000;
          // After twenty minutes the step ends and the leases are renewed again; the run it holds ends after an hour.
          if (clock - began >= 20 * 60_000 && !stopped()) inst.store.run('UPDATE leases SET expires_at = ?', clock + 90_000);
          if (clock - began >= 60 * 60_000) finishRun(inst.store, 'held');
        },
      });
      svc.now = () => clock;
      const summary = await rebuild({ ...inst.options, startTimeoutMs: 180_000 }, svc);
      assert.deepEqual(svc.deploys(), told ? ['Stop', 'Install', 'Start'] : ['Start', 'Stop', 'Install', 'Start'],
        told ? 'a supervisor that runs is never started over' : 'one start where the processes cannot be read, and no failure after it');
      assert.deepEqual(summary.resumed, ['alpha']);
      assert.equal(inst.store.get("SELECT state FROM operations WHERE id = 'held'").state, 'finished');
      assert.ok(clock - began >= 60 * 60_000, 'it waited for the run');
    } finally { inst.close(); }
  }
});

test('the supervisor is told from the other processes of an installation by its command line', () => {
  const runtime = 'C:\\farm\\.local\\runtime';
  const one = (line) => supervisorAmong([line], runtime);
  assert.equal(one('"C:\\Program Files\\nodejs\\node.exe" --no-warnings C:\\farm\\.local\\runtime\\src\\supervisor\\cli.mjs serve --data C:\\farm\\.local\\supervisor'), true);
  assert.equal(one('node "c:/FARM/.local/runtime/src/supervisor/cli.mjs" serve'), true, 'either separator, any case, quoted or not');
  assert.equal(one('node C:\\farm\\.local\\runtime\\src\\supervisor\\cli.mjs keep --data C:\\farm\\.local\\supervisor'), false, 'the keeper holds no campaign');
  assert.equal(one('node C:\\farm\\.local\\runtime\\src\\supervisor\\cli.mjs docker-gate --data C:\\farm\\.local\\supervisor'), false);
  assert.equal(one('node C:\\other\\.local\\runtime\\src\\supervisor\\cli.mjs serve'), false, 'another installation');
  assert.equal(supervisorAmong([], runtime), false);
  assert.equal(supervisorAmong(['', null, 'node C:\\farm\\.local\\runtime\\src\\dashboard\\main.mjs'], runtime), false);
  // A node process of another account shows no command line: it may be the supervisor, so "none runs" cannot be said.
  assert.equal(supervisorAmong(['?', 'node C:\\farm\\.local\\runtime\\src\\dashboard\\main.mjs'], runtime), null);
  assert.equal(supervisorAmong(['?', 'node C:\\farm\\.local\\runtime\\src\\supervisor\\cli.mjs serve'], runtime), true);
});

test('a runtime that may be half replaced is never started as it is, and without STOP the message says what gets the rebuild going', { skip }, async () => {
  // Both installs fail, so the runtime is half replaced with STOP in place; then STOP is taken away by hand.
  //   loads  whether the half-replaced runtime's CLI loads: deploy.ps1's Stop step writes STOP through it;
  //   open   whether work was opened meanwhile (the coordinator has no admission gate) with no supervisor to record it.
  for (const { loads, open } of [{ loads: true, open: true }, { loads: false, open: false }, { loads: false, open: true }]) {
    const inst = installation();
    const label = `CLI ${loads ? 'loads' : 'does not load'}, ${open ? 'work is open' : 'no work is open'}`;
    try {
      register(inst.store, 'alpha');
      let npm = false, half = false, clock = Date.now();
      const startedHalf = [];
      const refuse = (stderr) => ({ exitCode: 1, stdout: '', stderr });
      const supervised = () => inst.store.get('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?', clock).n > 0;
      const svc = services(inst, {
        runs: supervised,
        onSleep: () => { clock += 15_000; },
        onDeploy: (step) => {
          if (step === 'Install') { half = !npm; return npm ? undefined : refuse('npm ci failed'); }
          if (step === 'Stop' && half && !loads) return refuse('cli.mjs stop failed (exit 1): Cannot find package');
          if (step === 'Start') startedHalf.push(half);
          return undefined;
        },
      });
      svc.now = () => clock;
      const head = () => svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout;
      await assert.rejects(rebuild(inst.options, svc), (error) => error.code === 'INSTALL_FAILED' && error.restored === false);
      assert.ok(half && existsSync(inst.paths.stop));
      rmSync(inst.paths.stop);
      npm = true;
      if (open) openRun(inst.store, 'left-open', 'alpha', 'T1');

      let before = svc.deploys().length;
      let error = await rebuild(inst.options, svc).then(() => null, (thrown) => thrown);
      if (loads) {
        // The previous revision is put back whole and started: its supervisor records the work.
        assert.equal(error?.code, 'RUNTIME_HALF_REPLACED', `${label}: ${error?.message}`);
        assert.equal(error.restored, true, error.message);
        assert.deepEqual(svc.deploys().slice(before), ['Stop', 'Install', 'Start'], label);
      } else {
        // The Stop step cannot write STOP, and nothing is installed without it: only a hand can put it back.
        assert.equal(error?.restored, false, `${label}: ${error?.message}`);
        assert.match(error.message, /Create the STOP file by hand \(.+STOP; what it contains does not matter\) and run npm run rebuild again\. With STOP in place it can install again/, label);
        assert.doesNotMatch(error.message, /Fix the cause and run npm run rebuild again: it installs/, `${label}: the same command alone does not get out of it`);
        assert.deepEqual(svc.deploys().slice(before), ['Stop'], `${label}: no install is tried without STOP`);
        assert.equal(inst.store.campaign('alpha').control, 'paused');
        assert.ok(existsSync(inst.paths.state) && !existsSync(inst.paths.stop));
        // The operator does what the message says.
        writeFileSync(inst.paths.stop, '');
        before = svc.deploys().length;
        error = await rebuild(inst.options, svc).then(() => null, (thrown) => thrown);
        assert.equal(error?.restored, true, `${label}: ${error?.message}`);
        assert.deepEqual(svc.deploys().slice(before), open ? ['Install', 'Start'] : ['Stop', 'Install', 'Start'], label);
      }
      assert.deepEqual(startedHalf, [false], `${label}: the only start was of a whole runtime`);
      assert.equal(head(), OLD);
      assert.equal(inst.store.campaign('alpha').control, 'registered');
      assert.ok(!existsSync(inst.paths.state) && !existsSync(inst.paths.stop) && !existsSync(inst.paths.lock));

      // The supervisor that runs again records the work, and the same command then installs the target.
      if (open) finishRun(inst.store, 'left-open');
      const summary = await rebuild(inst.options, svc);
      assert.deepEqual([summary.resumed, head(), startedHalf.at(-1)], [['alpha'], TARGET, false], label);
    } finally { inst.close(); }
  }
});

test('a STOP from before the rebuild that is taken away while the rebuild is unfinished in its drain is not written back', { skip }, async () => {
  const inst = installation();
  try {
    register(inst.store, 'alpha');
    // The operator had stopped the farm before the rebuild.
    writeFileSync(inst.paths.stop, 'stop');
    inst.store.run('UPDATE leases SET expires_at = ?', Date.now() - 1);
    let broken = true;
    const svc = services(inst, { onDeploy: (step) => (broken ? { exitCode: 1, stdout: '', stderr: `${step} failed` } : undefined) });
    const starts = () => svc.calls.filter((call) => call[0] === 'deploy' && call[1] === 'Start').map((call) => call[2].keepStop);
    // Its Stop fails, and so does the start of the restore: the rebuild is left before its own stop, the STOP from before in place.
    await assert.rejects(rebuild(inst.options, svc), (error) => error.code === 'STOP_FAILED' && error.restored === false);
    assert.deepEqual([svc.deploys(), starts()], [['Stop', 'Start'], [true]]);
    assert.deepEqual([JSON.parse(readFileSync(inst.paths.state, 'utf8')).phase, existsSync(inst.paths.stop)], ['draining', true]);
    // The operator takes STOP away, and the supervisor runs again.
    rmSync(inst.paths.stop);
    inst.store.run('UPDATE leases SET expires_at = ?', Date.now() + 3_600_000);
    broken = false;
    const summary = await rebuild(inst.options, svc);
    assert.deepEqual(starts(), [true, false], 'the start at the end does not keep a STOP that was taken away');
    assert.deepEqual([summary.resumed, summary.stopKept, existsSync(inst.paths.stop)], [['alpha'], false, false]);
    assert.equal(svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout, TARGET);
  } finally { inst.close(); }
});

test('a STOP taken away by hand after the backup does not lead the same command into a refused install', { skip }, async () => {
  // Also when the operator had stopped the supervisor before the rebuild: that STOP went with it and is not written back.
  for (const stoppedBefore of [false, true]) {
    const inst = installation();
    try {
      register(inst.store, 'alpha');
      if (stoppedBefore) writeFileSync(inst.paths.stop, 'stop');
      let broken = true;
      // The install fails for the new revision and for the previous one: the restore cannot finish, and STOP is in place.
      const svc = services(inst, { onDeploy: (step) => (broken && step === 'Install' ? { exitCode: 1, stdout: '', stderr: 'npm ci failed' } : undefined) });
      await assert.rejects(rebuild(inst.options, svc), (error) => error.code === 'INSTALL_FAILED' && error.restored === false);
      assert.ok(existsSync(inst.paths.stop));
      assert.equal(JSON.parse(readFileSync(inst.paths.state, 'utf8')).phase, 'backed-up');
      // Someone removes STOP by hand, as a stopped farm invites.
      rmSync(inst.paths.stop);
      broken = false;
      const before = svc.deploys().length;
      const summary = await rebuild(inst.options, svc);
      assert.deepEqual(svc.deploys().slice(before), ['Stop', 'Install', 'Start'], 'it stops again first: nothing is installed without STOP');
      assert.deepEqual([summary.resumed, summary.stopKept, existsSync(inst.paths.stop)], [['alpha'], false, false]);
      assert.equal(svc.exec('git', ['rev-parse', 'HEAD'], { cwd: inst.paths.runtime }).stdout, TARGET);
      assert.ok(existsSync(summary.firstBackup) && existsSync(summary.backup) && summary.firstBackup !== summary.backup);
    } finally { inst.close(); }
  }
});

test('when the restore fails too, the same command continues without repeating a step and resumes only what it paused and nobody changed', { skip }, async () => {
  const inst = installation();
  const originalGet = Store.prototype.get;
  try {
    for (const id of ['alpha', 'beta']) register(inst.store, id);
    openRun(inst.store, 'done-run', 'alpha', 'T1');
    finishRun(inst.store, 'done-run');
    let installs = 0;
    let competingOwner = false, checkedConcurrentWriter = false;
    inst.store.db.exec('PRAGMA busy_timeout=0');
    const svc = services(inst, { onDeploy: (step) => {
      if (step === 'Start') competingOwner = true;
      // The install of the new revision fails, and so does putting the previous one back.
      if (step === 'Install' && ++installs <= 2) return { exitCode: 1, stdout: '', stderr: 'npm ci failed' };
    } });
    Store.prototype.get = function (sql, ...args) {
      const row = originalGet.call(this, sql, ...args);
      if (competingOwner && sql.includes("kind = 'paused'") && args[0] === 'alpha') {
        competingOwner = false;
        // A separate dashboard connection tries to replace the pause after the resume guard reads it.
        assert.throws(() => inst.store.tx(() => {
          campaignStart(inst.store, inst.store.campaign('alpha').declaration);
          campaignPause(inst.store, 'alpha', 'new owner pause');
        }), /locked|busy/i);
        checkedConcurrentWriter = true;
      }
      return row;
    };
    await assert.rejects(rebuild(inst.options, svc), (error) => error.code === 'INSTALL_FAILED' && error.restored === false);
    assert.equal(inst.store.campaign('alpha').control, 'paused');
    assert.equal(inst.store.campaign('beta').control, 'paused');
    assert.ok(existsSync(inst.paths.state) && !existsSync(inst.paths.lock));

    // While it is down the owner resumes beta and pauses it again: that pause is the owner's, not the rebuild's.
    campaignStart(inst.store, inst.store.campaign('beta').declaration);
    campaignPause(inst.store, 'beta', 'owner pause');

    const summary = await rebuild(inst.options, svc);
    assert.deepEqual(svc.deploys(), ['Stop', 'Install', 'Install', 'Install', 'Start']);
    assert.deepEqual(summary.resumed, ['alpha']);
    assert.deepEqual(summary.kept.map((entry) => entry.id), ['beta']);
    assert.equal(inst.store.campaign('alpha').control, 'registered');
    assert.equal(inst.store.campaign('beta').control, 'paused');
    assert.equal(lastPause(inst.store, 'beta'), 'owner pause');
    assert.equal(inst.store.get("SELECT COUNT(*) AS n FROM journal WHERE campaign_id = 'alpha' AND kind = 'paused'").n, 1);
    assert.equal(lastPause(inst.store, 'alpha'), pauseReason(summary.id));
    assert.equal(inst.store.get('SELECT COUNT(*) AS n FROM operations').n, 1);
    assert.ok(!existsSync(inst.paths.state));
    assert.equal(checkedConcurrentWriter, true);
  } finally { Store.prototype.get = originalGet; inst.close(); }
});

test('a dirty checkout, a revision that is not the trusted main or another maintenance session is refused before anything is paused or stopped', { skip }, async () => {
  const inst = installation();
  try {
    register(inst.store, 'alpha');
    const dirty = (where) => (cwd) => ok(cwd === where ? ' M src/supervisor/api.mjs\n' : '');
    const cases = [
      [{ 'status --porcelain': dirty(inst.options.source) }, 'SOURCE_NOT_CLEAN'],
      [{ 'status --porcelain': dirty(inst.paths.runtime) }, 'RUNTIME_NOT_CLEAN'],
      [{ 'rev-parse --verify --quiet refs/remotes/origin/main^{commit}': () => ok('c'.repeat(40)) }, 'SOURCE_NOT_AT_TARGET'],
      [{ 'fetch -q origin': () => ({ exitCode: 128, stdout: '', stderr: 'fetch failed' }) }, 'TARGET_NOT_TRUSTED'],
    ];
    for (const [git, code] of cases) {
      const svc = services(inst, { git });
      await assert.rejects(rebuild(inst.options, svc), (error) => error.code === code);
      assert.deepEqual(svc.deploys(), []);
      assert.equal(inst.store.campaign('alpha').control, 'registered');
      assert.ok(!existsSync(inst.paths.state) && !existsSync(inst.paths.lock));
    }
    // Another session maintaining the runtime holds the installation's lock: refused, and its lock is left in place.
    writeFileSync(inst.paths.lock, 'held by another maintenance session');
    const svc = services(inst);
    await assert.rejects(rebuild(inst.options, svc), (error) => error.code === 'MAINTENANCE_IN_PROGRESS');
    assert.deepEqual(svc.calls, []);
    assert.equal(inst.store.campaign('alpha').control, 'registered');
    assert.ok(!existsSync(inst.paths.state) && existsSync(inst.paths.lock));
    for (const pid of [process.pid, process.pid + 1]) {
      const holder = JSON.stringify({ owner: 'aiworks rebuild', pid, token: 'live-owner' });
      writeFileSync(inst.paths.lock, holder);
      svc.processAlive = () => true;
      await assert.rejects(rebuild(inst.options, svc), { code: 'REBUILD_IN_PROGRESS' });
      assert.equal(readFileSync(inst.paths.lock, 'utf8'), holder);
      assert.deepEqual(svc.calls, []);
    }
  } finally { inst.close(); }
});
