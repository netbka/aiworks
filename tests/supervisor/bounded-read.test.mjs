// A timed-out bounded read stops every process it started before it settles (aiworks#140): a helper that outlived the
// deadline could keep writing refs after the controller had judged the read failed. A read whose processes were not all
// shown ended keeps its checkout from being read again until they are.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execBounded, execContained, settleContained, treeKill } from '../../src/supervisor/adapters/git.mjs';
import { Controller } from '../../src/supervisor/controller.mjs';
import { POWERSHELL, readJsonIfExists, runnerIdentified } from '../../src/supervisor/proc.mjs';
import { Store } from '../../src/supervisor/store.mjs';
import { environment, ROOT, skipWithoutSqlite, sleep } from './helpers.mjs';

const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// A parent that starts a helper and hangs. The helper stands in for a fetch's remote helper: it records its pid, then
// writes after the deadline.
function hungTree(dir) {
  const pidFile = join(dir, 'helper.pid'), late = join(dir, 'late-write');
  const helper = join(dir, 'helper.mjs');
  writeFileSync(helper, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => writeFileSync(${JSON.stringify(late)}, 'written after the deadline'), 4000);`);
  const parent = join(dir, 'parent.mjs');
  writeFileSync(parent, `import { spawn } from 'node:child_process';
spawn(process.execPath, [${JSON.stringify(helper)}], { stdio: 'ignore', windowsHide: true });
setInterval(() => {}, 1000);`);
  return { parent, pidFile, late };
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-bounded-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

test('a read that times out has stopped its whole process tree when it settles', async (t) => {
  const { parent, pidFile, late } = hungTree(tempDir(t));
  const result = await execBounded([process.execPath, parent], [], { timeoutMs: 2000 });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ETIMEDOUT');
  assert.equal(result.contained, undefined, 'the tree stop was shown to finish');
  assert.ok(existsSync(pidFile), 'the helper was running before the deadline');
  assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false, 'the helper is gone when the read settles');
  await sleep(3000);
  assert.equal(existsSync(late), false, 'nothing the read started writes after it settled');
});

test('a child gone before taskkill looks for it is not taken as a stopped tree', { skip: process.platform !== 'win32' && 'Windows taskkill only' }, async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
  // Block the event loop while the child exits: Node has not yet seen its exit, so taskkill finds no process (exit 128).
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  assert.equal(child.exitCode, null);
  assert.equal(await treeKill(child, 10_000), false, 'its helpers could no longer be found, so their end is not shown');
});

test('a contained fetch that times out has shown its whole tree ended and keeps no receipt', async (t) => {
  const dir = tempDir(t), runRoot = join(dir, 'runs');
  const { parent, pidFile, late } = hungTree(dir);
  const result = await execContained([process.execPath, parent], [], { cwd: dir, runRoot, timeoutMs: 2000 });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ETIMEDOUT');
  assert.equal(result.contained, undefined, 'the job was shown empty');
  assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false, 'the helper is gone when the read settles');
  assert.deepEqual(readdirSync(runRoot), [], 'a run shown ended keeps no receipt');
  await sleep(3000);
  assert.equal(existsSync(late), false, 'nothing the read started writes after it settled');
});

const windowsOnly = { skip: !POWERSHELL && 'Windows job containment only' };
const RUNNER = join(ROOT, 'src', 'supervisor', 'runner.mjs');
// A run folder as execContained leaves it, for a command given as Node source; an earlier version's has no `jobRecord`.
function runFolder(runRoot, name, source, spec = { jobRecord: true }) {
  const runDir = join(runRoot, name);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'prompt.txt'), '');
  writeFileSync(join(runDir, 'spec.json'), JSON.stringify({ cwd: runRoot, timeoutMs: 60_000, heartbeatMs: 1000, argv: [process.execPath, '-e', source], ...spec }));
  return runDir;
}

test('an earlier version\'s run whose start is unknown stays a receipt until its end is shown', async (t) => {
  const runRoot = join(tempDir(t), 'runs');
  const runDir = runFolder(runRoot, 'read-earlier', '', {});
  writeFileSync(join(runDir, 'run.lock'), '');
  writeFileSync(join(runDir, 'runner.json'), JSON.stringify({ pid: 1, startedAt: 1 }));
  // Neither its age nor a missing process is proof: its command may run in a job nothing names.
  for (let pass = 0; pass < 2; pass += 1) assert.equal(await settleContained(runRoot), 1);
  assert.ok(existsSync(join(runDir, 'spec.json')), 'nothing is taken from it');
  writeFileSync(join(runDir, 'result.json'), JSON.stringify({ attached: false }));
  assert.equal(await settleContained(runRoot), 0);
});

test('a run that recorded no job is settled, and a runner that comes late or was still starting runs nothing', windowsOnly, async (t) => {
  const dir = tempDir(t), runRoot = join(dir, 'runs'), mark = join(dir, 'ran');
  const source = `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'ran')`;
  // The folder is some process's working directory, as a late runner's would be, so Windows cannot remove it yet.
  const unstarted = runFolder(runRoot, 'read-unstarted', source), locked = runFolder(runRoot, 'read-locked', source);
  writeFileSync(join(locked, 'run.lock'), '');
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: unstarted, stdio: 'ignore', windowsHide: true });
  // This one has its lock and its spec read, and is on its way to its job.
  const starting = runFolder(runRoot, 'read-starting', source);
  const runner = spawn(process.execPath, [RUNNER, starting], { cwd: dir, stdio: 'ignore', windowsHide: true });
  const over = [holder, runner].map((child) => new Promise((resolve) => { child.once('exit', resolve); }));
  try {
    while (!existsSync(join(starting, 'runner.json')) && runner.exitCode === null) await sleep(5);
    assert.equal(existsSync(join(starting, 'job.json')), false, 'the runner has not come to its job');
    assert.equal(await settleContained(runRoot), 0);
    const late = spawnSync(process.execPath, [RUNNER, unstarted], { windowsHide: true, timeout: 30_000 });
    assert.notEqual(late.status, 0);
    await over[1];
    assert.equal(existsSync(mark), false, 'no command ran');
  } finally { holder.kill(); runner.kill(); await Promise.all(over); }
});

test('a run whose runner ended before it recorded its attached job is settled only with its command stopped', windowsOnly, async (t) => {
  const dir = tempDir(t), runRoot = join(dir, 'runs'), beat = join(dir, 'beat');
  const runDir = runFolder(runRoot, 'read-attached', `const fs = require('node:fs'), fd = fs.openSync(${JSON.stringify(beat)}, 'w'); for (;;) fs.writeSync(fd, process.hrtime.bigint() + '\\n');`);
  // The runner stalls in its second runner.json write, the one that names the job: the command runs meanwhile.
  const stall = join(dir, 'stall.cjs');
  writeFileSync(stall, `const fs = require('node:fs'), rename = fs.renameSync; let writes = 0;
fs.renameSync = function (from, to) {
  if (String(to).endsWith('runner.json') && ++writes === 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
  return rename.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();`);
  const runner = spawn(process.execPath, ['--require', stall, RUNNER, runDir], { stdio: 'ignore', windowsHide: true });
  const over = new Promise((resolve) => { runner.once('exit', resolve); });
  try {
    while (!existsSync(beat) || !readFileSync(beat, 'utf8')) { assert.equal(runner.exitCode, null); await sleep(20); }
    assert.equal(runnerIdentified(readJsonIfExists(join(runDir, 'runner.json'))), false, 'only its pid is recorded by the runner');
    runner.kill();
    while (await settleContained(runRoot)) await sleep(1);
    const settled = process.hrtime.bigint();
    await sleep(500);
    assert.ok(BigInt(readFileSync(beat, 'utf8').trim().split('\n').at(-1)) < settled, 'the command wrote nothing after its run was settled');
  } finally { runner.kill(); await over; }
});

test('a checkout with a fetch not shown ended is not read again until its end is shown', { skip: skipWithoutSqlite || (!POWERSHELL && 'Windows job containment only') }, async (t) => {
  const env = environment(); const store = new Store(join(env.dataDir, 'supervisor.db'));
  t.after(() => { store.close(); env.cleanup(); });
  const controller = new Controller({ store, config: env.config, dataDir: env.dataDir, fault: null });
  const logs = [];
  controller.log = (line) => logs.push(line);
  const runRoot = controller.baseReadRoot(env.repo);
  // A run left by an earlier controller whose job is still running: a hung fetch with a live helper.
  const { parent, pidFile, late } = hungTree(env.tmp);
  const leftover = join(runRoot, 'read-leftover');
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, 'prompt.txt'), '');
  writeFileSync(join(leftover, 'spec.json'), JSON.stringify({ cwd: env.tmp, timeoutMs: 600_000, heartbeatMs: 1000, argv: [process.execPath, parent] }));
  const runner = spawn(process.execPath, [join(ROOT, 'src', 'supervisor', 'runner.mjs'), leftover], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { runner.kill(); } catch { /* gone */ } });
  while (!runnerIdentified(readJsonIfExists(join(leftover, 'runner.json'))) || !existsSync(pidFile)) await sleep(100);
  const helper = Number(readFileSync(pidFile, 'utf8'));
  // And an earlier version's run whose runner recorded itself but not its job, with no result: its end cannot be shown.
  const unproven = join(runRoot, 'read-unproven');
  mkdirSync(unproven);
  writeFileSync(join(unproven, 'run.lock'), '');
  writeFileSync(join(unproven, 'spec.json'), JSON.stringify({ cwd: env.tmp, argv: [] }));
  writeFileSync(join(unproven, 'runner.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));

  const sha = git(env.repo, 'rev-parse', 'HEAD');
  for (const fresh of [false, true]) {
    assert.deepEqual(await controller.fetchBase(env.repo, 'main', null, { fresh }), { ok: false, sha: null, failure: 'uncontained' });
  }
  assert.equal(alive(helper), false, 'the job of the identified run was stopped through its runner identity');
  assert.equal(existsSync(leftover), false, 'its receipt goes once its end is shown');
  assert.equal(git(env.repo, 'for-each-ref', 'refs/aiworks/base/'), '', 'nothing was fetched into the checkout meanwhile');
  assert.ok(logs.includes('base read unavailable: uncontained'));

  // The runner's own drained result is the proof that ends the wait.
  writeFileSync(join(unproven, 'result.json'), JSON.stringify({ containment: 'windows-job-v1', containmentStopped: true, attached: true }));
  assert.deepEqual(await controller.fetchBase(env.repo, 'main', null), { ok: true, sha });
  assert.deepEqual(readdirSync(runRoot), [], 'no receipt is left once every run is shown ended');
  await sleep(4000);
  assert.equal(existsSync(late), false, 'the stopped helper never wrote');
});
