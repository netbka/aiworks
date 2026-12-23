// AIWorks rebuild (`npm run rebuild`, docs/SUPERVISOR.md section 6, "Rebuild"): the upgrade procedure of AGENTS.md as
// one resumable command. It checks everything before it changes anything, pauses the running campaigns, lets every open
// run finish and be recorded, stops the supervisor and dashboard and proves they exited, backs up the drained store,
// installs the exact trusted revision with its locked dependencies, checks it, starts it, compares the preserved state
// and resumes only the campaigns this invocation paused, under their identical registered declaration.
// Every step is recorded in a private state file under <data>/rebuild before or after it acts, so running the same
// command again after a failure or a crash continues from the first step not finished, never repeats one that finished
// (except when the supervisor may have run again since the stop, after a restore that started the previous runtime or a
// STOP removed by hand: then it stops and backs up afresh, keeping the first backup), and never resumes a campaign it did
// not pause. External commands come from `services` (scripts/supervisor/rebuild.mjs
// runs them hidden through ProcessStartInfo); this module only reads and writes the store and the private files.
// A failure after the supervisor was stopped never leaves it stopped (AW-027): the runtime that ran before is put back and
// started, the campaigns this rebuild paused are resumed, and the error says what failed (restore, below).
// A farm that somebody stopped on purpose stays stopped: the rebuild never removes a STOP file it did not write and starts
// nothing under one (judgeStop), and it never starts a runtime that it knows may be half replaced (unheld).
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { campaignPause, campaignStart } from './api.mjs';
import { authorityDigest, canonicalJson } from './campaign.mjs';
import { writeAtomic } from './proc.mjs';
import { selfHostingSettings } from './self-hosting.mjs';
import { Store } from './store.mjs';

export class RebuildError extends Error {
  constructor(code, message) { super(message); this.name = 'RebuildError'; this.code = code; }
}

const SHA = /^[0-9a-f]{40}$/;
// The steps in order; state.phase is the last one finished. 'draining' covers pause, drain and stop, which repeat safely.
const PHASES = ['draining', 'stopped', 'backed-up', 'installed', 'started', 'resumed'];
const TAIL = 4000;
// A supervisor whose last lease ended less than this ago is not asked about at all: a step a little longer than a lease
// is ordinary. Past it the rebuild looks at the STOP file and at the supervisor's process (unheld).
const LEASE_SLACK_MS = 120_000;
const digest = (value) => createHash('sha256').update(canonicalJson(value ?? null), 'utf8').digest('hex');

/**
 * The installation an AIWorks root holds (docs/SUPERVISOR.md section 6). Everything the rebuild writes is under <data>/rebuild,
 * except the installation's runtime maintenance lock, which every session maintaining the runtime takes.
 */
export function installationPaths(root) {
  const data = join(root, '.local', 'supervisor');
  const dir = join(data, 'rebuild');
  return { root, data, runtime: join(root, '.local', 'runtime'), cli: join(root, '.local', 'runtime', 'src', 'supervisor', 'cli.mjs'),
    db: join(data, 'supervisor.db'), config: join(data, 'config.json'), stop: join(data, 'STOP'), dir, state: join(dir, 'state.json'),
    lock: join(root, '.local', 'runtime-maintenance.lock') };
}

/** The pause reason that marks a campaign as paused by this invocation, and by nothing else. */
export const pauseReason = (id) => `AIWorks rebuild ${id}: paused for maintenance; npm run rebuild resumes it`;

const hasTable = (store, name) => Boolean(store.get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", name));

/**
 * Work still open in the store: campaign runs (workers, verifiers, repairs, browser runs), coordinator and planning runs,
 * and release steps started without an outcome. None may be open when the runtime is replaced.
 */
export function openWork(store) {
  const open = store.all("SELECT campaign_id, task_id, kind FROM operations WHERE state IN ('recorded', 'dispatched') ORDER BY created_at")
    .map((op) => `${op.campaign_id}/${op.task_id} ${op.kind} run`);
  if (hasTable(store, 'coordinator_runs')) {
    open.push(...store.all("SELECT id FROM coordinator_runs WHERE state IN ('recorded', 'dispatched')").map((run) => `coordinator run ${run.id}`));
  }
  if (hasTable(store, 'releases')) {
    open.push(...store.all(`SELECT id, step FROM releases WHERE step IS NOT NULL AND step_outcome IS NULL
      AND state NOT IN ('unknown', 'rollback-failed', 'accepted', 'rolled-back', 'refused')`).map((r) => `release ${r.id} step ${r.step}`));
  }
  if (hasTable(store, 'release_activity')) {
    open.push(...store.all('SELECT release_id FROM release_activity').map((r) => `release command custody ${r.release_id}`));
  }
  return open;
}

/**
 * Whether one of these node processes is the supervisor of the runtime at `runtime`: node running that runtime's
 * `src/supervisor/cli.mjs serve`, found by its full script path as deploy.ps1 finds it. The keeper (`keep`) alone is
 * not one: it only starts `serve` again and holds no campaign. Each entry is a command line, or `?` for a process whose
 * command line could not be read (another account's): with one of those and no supervisor seen the answer is null,
 * since it cannot be told.
 */
export function supervisorAmong(commandLines, runtime) {
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const script = [...String(runtime).split(/[\\/]+/).filter(Boolean), 'src', 'supervisor', 'cli.mjs'].map(literal).join('[\\\\/]+');
  const serve = new RegExp(`${script}"?\\s+"?serve"?(?:\\s|$)`, 'i');
  const lines = commandLines.map((line) => String(line ?? '').trim());
  return lines.some((line) => serve.test(line)) ? true : lines.includes('?') ? null : false;
}

/** What must survive the rebuild, per campaign: authority, budget use, task outcomes and retry timers, runs and history. */
export function snapshot(store) {
  const campaigns = {};
  for (const c of store.all('SELECT * FROM campaigns ORDER BY created_at, id')) {
    const journal = store.get('SELECT COUNT(*) AS n, MAX(seq) AS last FROM journal WHERE campaign_id = ?', c.id);
    campaigns[c.id] = {
      control: c.control, scopeDigest: c.scope_digest, authorizationVersion: c.authorization_version, authority: authorityDigest(c.declaration),
      runsUsed: c.runs_used,
      tasks: Object.fromEntries(store.tasks(c.id).map((t) => [t.task_id, { state: t.state, attempts: t.attempts, repairRounds: t.repair_rounds,
        headSha: t.head_sha, verifiedSha: t.verified_sha, prUrl: t.pr_url, retryAt: t.retry_at, result: digest(t.result) }])),
      operations: Object.fromEntries(store.all('SELECT id, state, outcome FROM operations WHERE campaign_id = ?', c.id)
        .map((op) => [op.id, digest([op.state, op.outcome])])),
      journal: { count: journal.n, last: journal.last ?? 0 },
    };
  }
  return { campaigns };
}

/**
 * The tasks of a cancelled campaign after the supervisor settled its cancel (controller.mjs endCancelled, #155): each step
 * that was not done ended as `cancelled` without a retry time, everything else as it was. A version that settles starts
 * before the comparison, so a campaign an earlier version had only marked cancelled may read either way.
 */
const cancelSettled = (tasks) => Object.fromEntries(Object.entries(tasks).map(([id, task]) =>
  [id, ['done', 'cancelled'].includes(task.state) ? task : { ...task, state: 'cancelled', retryAt: null }]));

/**
 * Differences between the drained snapshot and the store now that would mean lost or altered data. A campaign still
 * paused or cancelled must be exactly as it was, except that a cancel may have been settled meanwhile; any campaign
 * keeps its authority, its recorded runs and its history,
 * and never spends less than before.
 */
export function preservationProblems(drained, store) {
  const now = snapshot(store);
  const problems = [];
  for (const [id, before] of Object.entries(drained.campaigns)) {
    const after = now.campaigns[id];
    if (!after) { problems.push(`${id} is no longer registered`); continue; }
    for (const key of ['scopeDigest', 'authorizationVersion', 'authority']) if (after[key] !== before[key]) problems.push(`${id}: ${key} changed`);
    if (after.runsUsed < before.runsUsed) problems.push(`${id}: recorded runs went down`);
    for (const [op, value] of Object.entries(before.operations)) if (after.operations[op] !== value) problems.push(`${id}: run ${op} changed or is missing`);
    const kept = store.get('SELECT COUNT(*) AS n FROM journal WHERE campaign_id = ? AND seq <= ?', id, before.journal.last).n;
    if (kept !== before.journal.count) problems.push(`${id}: journal history changed`);
    if (after.control === before.control && ['paused', 'cancelled'].includes(before.control)) {
      if (after.runsUsed !== before.runsUsed) problems.push(`${id}: run count changed while ${before.control}`);
      const same = canonicalJson(after.tasks) === canonicalJson(before.tasks)
        || before.control === 'cancelled' && canonicalJson(after.tasks) === canonicalJson(cancelSettled(before.tasks));
      if (!same) problems.push(`${id}: tasks, outcomes or retry timers changed while ${before.control}`);
    }
  }
  return problems;
}

const latestPause = (store, id) => store.get("SELECT seq, detail FROM journal WHERE campaign_id = ? AND kind = 'paused' ORDER BY seq DESC LIMIT 1", id);

/** Why a campaign this invocation paused may not be resumed by it, or null when it may. */
function resumeRefusal(store, entry) {
  const c = store.campaign(entry.id);
  if (!c) return 'it is no longer registered';
  if (c.control !== 'paused') return `it is ${c.control} now, not paused`;
  if (latestPause(store, entry.id)?.seq !== entry.pauseSeq) return 'it was paused again since, for another reason';
  if (c.scope_digest !== entry.scopeDigest || c.authorization_version !== entry.authorizationVersion || authorityDigest(c.declaration) !== entry.authority) {
    return 'its authority changed while it was paused';
  }
  return null;
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const tail = (text) => { const value = String(text ?? ''); return value.length > TAIL ? value.slice(-TAIL) : value; };
const refuse = (code, message) => { throw new RebuildError(code, `${message}; nothing was changed`); };

/**
 * Run the rebuild of the installation at `options.root` from the operator checkout `options.source`.
 * services: { exec(file, args, { cwd, timeoutMs }), maintain(step, { sha, main, keepStop }), dashboardAnswers(port),
 * processAlive(pid), supervisorRunning(), sleep(ms), now(), log(line) }; exec and maintain resolve to { exitCode, stdout,
 * stderr }. supervisorRunning says whether a supervisor process of this installation runs now (supervisorAmong); it may
 * be missing or answer null, which means that it cannot be told.
 */
export async function rebuild(options, services) {
  const root = resolve(options.root);
  const source = resolve(options.source);
  const { waitMinutes = 240, port = 4318, node = process.execPath, pollMs = 15_000, startTimeoutMs = 180_000 } = options;
  const now = services.now ?? Date.now;
  const log = services.log ?? (() => {});
  const paths = installationPaths(root);
  for (const [what, path] of [['installation root', root], ['data directory', paths.data], ['supervisor.db', paths.db], ['config.json', paths.config],
    ['runtime checkout', paths.cli]]) {
    if (!existsSync(path)) refuse('INSTALLATION_NOT_FOUND', `no ${what} at ${path}: --root must name the root of an existing AIWorks installation`);
  }
  mkdirSync(paths.dir, { recursive: true });
  const releaseLock = acquireLock(paths, services, now);
  let state = readJson(paths.state);
  const save = () => writeAtomic(paths.state, `${JSON.stringify(state, null, 2)}\n`);
  const evidence = (step, entry) => {
    if (state) appendFileSync(join(paths.dir, state.id, 'steps.jsonl'), `${JSON.stringify({ at: new Date(now()).toISOString(), step, ...entry })}\n`);
  };
  const exec = async (step, file, args, cwd, timeoutMs = 120_000) => {
    const out = await services.exec(file, args, { cwd, timeoutMs });
    evidence(step, { command: [file, ...args], cwd, exitCode: out.exitCode, stdout: tail(out.stdout), stderr: tail(out.stderr) });
    return { exitCode: out.exitCode, stdout: String(out.stdout ?? ''), stderr: String(out.stderr ?? '') };
  };
  const git = (step, args, cwd) => exec(step, 'git', args, cwd);
  // What tells one STOP file from another: when it was written and what it says. `state.ownStop` is the STOP this
  // rebuild's own Stop step left, so a STOP in place that is not that one was written by somebody else (judgeStop).
  const stopMark = () => { try { return `${statSync(paths.stop).mtimeMs}:${readFileSync(paths.stop, 'utf8').slice(0, 200)}`; } catch { return null; } };
  const maintain = async (step, params = {}) => {
    log(`deploy.ps1 -Step ${step}`);
    const out = await services.maintain(step, params);
    evidence(`deploy-${step.toLowerCase()}`, { params, exitCode: out.exitCode, stdout: tail(out.stdout), stderr: tail(out.stderr) });
    for (const line of String(out.stdout ?? '').split(/\r?\n/).filter(Boolean)) log(`  ${line}`);
    if (step === 'Stop') { state.ownStop = stopMark(); save(); }
    return out;
  };
  const withStore = (fn, { readOnly = true } = {}) => {
    const store = new Store(paths.db, { readOnly });
    try { return fn(store); } finally { store.close(); }
  };
  const reached = (phase) => PHASES.indexOf(state.phase) >= PHASES.indexOf(phase);
  const halt = (code, message) => {
    throw new RebuildError(code, `${message}; ${state ? 'nothing more was changed, and the campaigns this rebuild paused stay paused until it finishes' : 'nothing was changed'}`);
  };

  try {
    // ---- Preflight: nothing changes before every check has passed. ----
    const settings = selfHostingSettings(readJson(paths.config) ?? {});
    const sourceStatus = await git('preflight', ['status', '--porcelain'], source);
    // The runtime is a worktree of the canonical AIWorks repository and shares its objects and refs; the installation
    // root may be a separate checkout without the new commits, so the target is resolved and checked in the runtime.
    const repo = paths.runtime;
    if (sourceStatus.exitCode !== 0 || sourceStatus.stdout.trim()) halt('SOURCE_NOT_CLEAN', `the operator checkout ${source} has uncommitted changes or is not a Git checkout`);
    const sourceHead = (await git('preflight', ['rev-parse', 'HEAD'], source)).stdout.trim();
    const runtimeStatus = await git('preflight', ['status', '--porcelain'], paths.runtime);
    if (runtimeStatus.exitCode !== 0 || runtimeStatus.stdout.trim()) halt('RUNTIME_NOT_CLEAN', `the runtime checkout ${paths.runtime} has local changes or is not a Git checkout`);
    let target = state?.target ?? null;
    if (!state || !reached('stopped')) {
      // The trusted main, never a typed hash: the main ledger's trusted tip (AW-005) or origin/main after a fetch.
      let tip = null;
      if (settings.local) {
        const out = await exec('preflight', node, [paths.cli, 'trusted-main', '--data', paths.data], paths.runtime);
        tip = out.exitCode === 0 ? out.stdout.split(/\r?\n/)[0].trim() : null;
        if (!SHA.test(tip ?? '')) halt('TARGET_NOT_TRUSTED', `trusted-main gave no trusted tip of local main: ${out.stderr.trim()}`);
      } else {
        const fetch = await git('preflight', ['fetch', '-q', 'origin'], repo);
        if (fetch.exitCode !== 0) halt('TARGET_NOT_TRUSTED', `git fetch origin failed: ${fetch.stderr.trim()}`);
        tip = (await git('preflight', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'], repo)).stdout.trim();
        if (!SHA.test(tip)) halt('TARGET_NOT_TRUSTED', 'the repository of the runtime has no origin/main');
      }
      if (!target) target = tip;
      else if (target !== tip && (await git('preflight', ['merge-base', '--is-ancestor', target, tip], repo)).exitCode !== 0) {
        halt('TARGET_NOT_TRUSTED', `${target}, the revision this rebuild started with, is no longer on the trusted main`);
      }
    }
    if (sourceHead !== target) {
      halt('SOURCE_NOT_AT_TARGET', `the operator checkout is at ${sourceHead || 'no commit'}, not the trusted ${target}: the rebuild runs only the reviewed code it installs. Check out ${target} there and run npm run rebuild again`);
    }
    if ((await git('preflight', ['cat-file', '-e', `${target}^{commit}`], repo)).exitCode !== 0) halt('TARGET_NOT_IN_REPOSITORY', `the repository of the runtime ${repo} does not have ${target}`);

    if (!state) {
      const fresh = withStore((store) => ({ stopPreexisting: existsSync(paths.stop), open: openWork(store) }));
      if (fresh.stopPreexisting && fresh.open.length) {
        halt('STOPPED_WITH_OPEN_WORK', `the supervisor is stopped (STOP) while work is open (${fresh.open.slice(0, 5).join(', ')}): nothing would record it. Remove STOP so the supervisor records it, or wait`);
      }
      const previousRuntime = (await git('preflight', ['rev-parse', 'HEAD'], paths.runtime)).stdout.trim();
      state = { version: 1, id: `${new Date(now()).toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomBytes(3).toString('hex')}`, target,
        trustedMain: settings.local ? 'local' : 'origin', previousRuntime, stopPreexisting: fresh.stopPreexisting, ownStop: null, phase: 'draining',
        stopWritten: false, paused: [], startedAt: new Date(now()).toISOString() };
      mkdirSync(join(paths.dir, state.id), { recursive: true });
      save();
      log(`rebuild ${state.id}: ${previousRuntime.slice(0, 12)} -> ${target} (trusted ${state.trustedMain} main)`);
    } else log(`rebuild ${state.id}: continuing after '${state.phase}' towards ${target}`);
    // After the stop and before the start, STOP must be in place: deploy.ps1 installs nothing without it, and a supervisor
    // started meanwhile may have opened runs and changed the store. When it was taken away by hand, the rebuild goes
    // back to the step that drains and stops; the first backup stays. A STOP that was there before the rebuild went with
    // it: whoever took it away wants the supervisor to run, so it is not written back at the end.
    if (['stopped', 'backed-up'].includes(state.phase) && !existsSync(paths.stop)) {
      log(`STOP is no longer in place after '${state.phase}': draining and stopping again before anything is installed${state.stopPreexisting ? '; the STOP from before the rebuild is not kept any more' : ''}`);
      state.phase = 'draining';
      state.stopWritten = false;
      state.stopPreexisting = false;
      save();
    }

    // From the first Stop until the new runtime is seen running, the supervisor is down because of this rebuild. A
    // failure in that stretch is answered by restore(): nothing is left stopped. A rebuild continued after a crash in it
    // starts there too.
    let down = !['draining', 'started', 'resumed'].includes(state.phase);
    try {
    // ---- Pause admissions, drain, stop and prove the drain. ----
    if (state.phase === 'draining') {
      const deadline = now() + waitMinutes * 60_000;
      // What this run did about open work that no supervisor holds (unheld).
      const settle = { startedAt: null, noted: -Infinity };
      for (;;) {
        pauseAdmissions();
        if (!state.stopWritten) {
          let noted = -Infinity;
          // A campaign registered while the drain waits is paused too, so nothing new is admitted.
          for (let open = withStore(openWork); open.length; pauseAdmissions(), open = withStore(openWork)) {
            if (now() >= deadline) {
              const idle = supervisorHolds(LEASE_SLACK_MS) ? '' : `, and ${unheldFor()}`;
              const kept = abandon();
              throw new RebuildError('DRAIN_TIMEOUT', `work was still open after ${waitMinutes} minutes (${open.slice(0, 5).join(', ')})${idle}; nothing was replaced and the campaigns this rebuild paused were resumed${kept.length ? `, except ${kept.map((k) => `${k.id} (${k.why})`).join(', ')}` : ''}. Run npm run rebuild again later`);
            }
            // Only a running supervisor finishes an open run or records how it ended (controller.mjs reconcile, on every
            // tick: a result is consumed, a run that never launched is launched, a run whose worker is gone is settled).
            // With none, waiting proves nothing, however long.
            if (!supervisorHolds(LEASE_SLACK_MS) && await unheld(open, settle) === 'half-replaced') {
              // The restore puts the previous revision back, starts it and resumes the campaigns: its supervisor records the work.
              down = true;
              throw new RebuildError('RUNTIME_HALF_REPLACED', `work is open (${open.slice(0, 5).join(', ')}), ${unheldFor()}, and the runtime may be half replaced by an earlier attempt, so it was not started as it is`);
            }
            if (now() - noted >= 300_000) { log(`waiting for ${open.length} open run(s) to finish and be recorded: ${open.slice(0, 5).join(', ')}`); noted = now(); }
            await services.sleep(pollMs);
          }
          judgeStop();
          state.stopWritten = true;
          save();
        }
        down = true;
        const stop = await maintain('Stop');
        if (stop.exitCode !== 0) throw new RebuildError('STOP_FAILED', `deploy.ps1 -Step Stop failed (exit ${stop.exitCode}): ${tail(stop.stderr).trim()}`);
        const open = withStore(openWork);
        if (!open.length) break;
        // Admitted between the drained check and STOP (the coordinator, a program wave or a reopened finished campaign has
        // no admission gate): the unchanged runtime starts again, records it, and the drain repeats. The run is never
        // stopped or started a second time.
        log(`opened while the supervisor stopped: ${open.slice(0, 5).join(', ')}; starting the unchanged runtime again to record it`);
        const start = await maintain('Start', { keepStop: state.stopPreexisting });
        if (start.exitCode !== 0) throw new RebuildError('START_FAILED', `deploy.ps1 -Step Start failed (exit ${start.exitCode}): ${tail(start.stderr).trim()}`);
        down = false;
        state.stopWritten = false;
        save();
      }
      state.phase = 'stopped';
      save();
      log('drained: no run is open and the supervisor and dashboard have exited');
    }

    // ---- Back up the drained store. Nothing writes it while the supervisor and dashboard are stopped. ----
    if (state.phase === 'stopped') {
      // The first copy is the store before anything of this rebuild was installed: once it is complete it is never
      // replaced. A rebuild that drains again takes its copy under another name; `backup` is the copy `drained` matches.
      const first = join(paths.dir, state.id, 'supervisor.db');
      if (state.backup && existsSync(first)) state.firstBackup = first;
      const backup = state.firstBackup ? join(paths.dir, state.id, 'supervisor.after-restart.db') : first;
      rmSync(backup, { force: true });
      const db = new DatabaseSync(paths.db, { readOnly: true });
      try { db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`); } finally { db.close(); }
      state.drained = withStore(snapshot);
      state.backup = backup;
      state.phase = 'backed-up';
      save();
      log(`drained store backed up to ${backup}${state.firstBackup ? `; the first backup stays at ${state.firstBackup}` : ''}`);
    }

    // ---- Install the exact trusted revision with its locked dependencies, then check it. ----
    if (state.phase === 'backed-up') {
      // Recorded first: from here the runtime may be half replaced, so a restore installs the previous one again.
      state.installStarted = true;
      save();
      const install = await maintain('Install', { sha: state.target, main: state.trustedMain });
      if (install.exitCode !== 0) throw new RebuildError('INSTALL_FAILED', `deploy.ps1 -Step Install failed (exit ${install.exitCode}): ${tail(install.stderr).trim()}`);
      const head = (await git('check', ['rev-parse', 'HEAD'], paths.runtime)).stdout.trim();
      const clean = await git('check', ['status', '--porcelain'], paths.runtime);
      // AIWorks has no bundle build: the runtime is its source at the commit plus `npm ci`. Loading the installed CLI with
      // its dependencies and reading the store through it is the build check.
      const smoke = await exec('check', node, [paths.cli, 'program-status', '--data', paths.data], paths.runtime);
      if (head !== state.target || clean.exitCode !== 0 || clean.stdout.trim() || smoke.exitCode !== 0) {
        throw new RebuildError('HEALTH_CHECK_FAILED', `the installed runtime failed its check (HEAD ${head || 'unknown'}, ${clean.stdout.trim() ? 'not clean' : 'clean'}, CLI exit ${smoke.exitCode}: ${tail(smoke.stderr).trim()})`);
      }
      state.phase = 'installed';
      save();
    }

    // ---- Start the new runtime and prove it runs the installed commit. ----
    if (state.phase === 'installed') {
      const start = await maintain('Start', { keepStop: state.stopPreexisting });
      if (start.exitCode !== 0) throw new RebuildError('START_FAILED', `deploy.ps1 -Step Start failed (exit ${start.exitCode}): ${tail(start.stderr).trim()}`);
      if (!state.stopPreexisting) await controllerStarted();
      const deadline = now() + 60_000;
      let answers = await services.dashboardAnswers(port);
      while (!answers && now() < deadline) { await services.sleep(2_000); answers = await services.dashboardAnswers(port); }
      state.dashboard = answers ? 'answering' : `not answering on 127.0.0.1:${port}`;
      state.phase = 'started';
      save();
    }
    } catch (error) {
      if (!down) throw error;
      throw await restore(error);
    }

    // ---- Compare with the drained state, then resume only what this invocation paused. ----
    if (state.phase === 'started') {
      const outcome = withStore((store) => {
        const problems = preservationProblems(state.drained, store);
        if (problems.length) {
          throw new RebuildError('STATE_CHANGED', `the store differs from the drained backup: ${problems.slice(0, 10).join('; ')}. No campaign was resumed; compare with ${state.backup} before resuming any by hand`);
        }
        return resumeOwn(store);
      }, { readOnly: false });
      state.result = outcome;
      state.phase = 'resumed';
      state.finishedAt = new Date(now()).toISOString();
      save();
    }
    const summary = { id: state.id, target: state.target, previousRuntime: state.previousRuntime, resumed: state.result.resumed, kept: state.result.kept,
      stopKept: state.stopPreexisting, dashboard: state.dashboard, backup: state.backup, ...(state.firstBackup ? { firstBackup: state.firstBackup } : {}),
      evidence: join(paths.dir, state.id) };
    renameSync(paths.state, join(paths.dir, state.id, 'state.json'));
    return summary;
  } finally {
    releaseLock();
  }

  // Pause every running campaign under this invocation's reason and record it, including one paused just before a crash.
  function pauseAdmissions() {
    const reason = pauseReason(state.id);
    withStore((store) => {
      for (const { id } of store.all("SELECT id FROM campaigns WHERE control = 'registered' ORDER BY created_at, id")) {
        // Its control changed since the read (an owner action): it is no longer this rebuild's to pause.
        try { campaignPause(store, id, reason, now()); }
        catch (error) { if (error.code !== 'INVALID_STATE') throw error; }
      }
      for (const { id } of store.all("SELECT id FROM campaigns WHERE control = 'paused' ORDER BY created_at, id")) {
        const last = latestPause(store, id);
        if (last?.detail?.reason !== reason || state.paused.some((entry) => entry.id === id && entry.pauseSeq === last.seq)) continue;
        const c = store.campaign(id);
        state.paused = state.paused.filter((entry) => entry.id !== id);
        state.paused.push({ id, pauseSeq: last.seq, scopeDigest: c.scope_digest, authorizationVersion: c.authorization_version, authority: authorityDigest(c.declaration) });
        log(`paused ${id}`);
      }
    }, { readOnly: false });
    save();
  }

  // Resume, with its identical registered declaration, each campaign this invocation paused that nobody changed since.
  function resumeOwn(store) {
    // Keep an owner action from slipping between the ownership check and the resume.
    return store.tx(() => {
      const resumed = [], kept = [];
      for (const entry of state.paused) {
        const why = resumeRefusal(store, entry);
        if (why) { kept.push({ id: entry.id, why }); log(`not resumed: ${entry.id}: ${why}`); continue; }
        campaignStart(store, store.campaign(entry.id).declaration, now());
        resumed.push(entry.id);
        log(`resumed ${entry.id}`);
      }
      return { resumed, kept };
    });
  }

  // Give up before anything was replaced: the campaigns this invocation paused run again and the state is filed away.
  function abandon() {
    const { kept } = withStore(resumeOwn, { readOnly: false });
    state.phase = 'abandoned';
    save();
    renameSync(paths.state, join(paths.dir, state.id, 'state.json'));
    return kept;
  }

  // Whether a supervisor is there to finish or record open work. Every campaign that needs a controller has a lease,
  // renewed on every tick, so with such campaigns and no lease that is live (or ended less than `slackMs` ago) none
  // runs. Without such a campaign no lease can prove it either way, and it is taken to run.
  function supervisorHolds(slackMs = 0) {
    return withStore((store) => !store.get("SELECT COUNT(*) AS n FROM campaigns WHERE control IN ('registered', 'paused', 'cancel-requested')").n
      || store.get('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?', now() - slackMs).n > 0);
  }

  function minutes(ms) { return `${Math.max(1, Math.round(ms / 60_000))} min`; }
  // For how long no supervisor has held the campaigns, in words.
  function unheldFor() {
    const at = withStore((store) => store.get('SELECT MAX(expires_at) AS at FROM leases').at);
    return Number.isFinite(at) && at <= now() ? `no supervisor has held the campaigns for ${minutes(now() - at)}` : 'no supervisor holds the campaigns';
  }
  // Whether a supervisor process of this installation runs now: true, false, or null when that cannot be told.
  async function supervisorRuns() {
    try { const answer = await services.supervisorRunning?.(); return typeof answer === 'boolean' ? answer : null; } catch { return null; }
  }

  // Whose STOP it is, read from the file before this rebuild's own Stop step, never only from what was recorded when the
  // rebuild began. `stopPreexisting` says that the farm is stopped on purpose: the rebuild then starts nothing and leaves
  // STOP in place at its end.
  //  - A STOP from before that is gone was taken away by hand: whoever did that wants the supervisor to run.
  //  - A STOP in place that is not the one this rebuild's own Stop step left (stopMark) was written by somebody else
  //    meanwhile: an operator, or a deploy in another session.
  //  - While the runtime may be half replaced, a STOP in place says nothing of the kind: an install needs it, and the
  //    rebuild's own message asks for it.
  function judgeStop() {
    const mark = stopMark();
    if (state.stopPreexisting && mark === null) {
      log('the STOP from before the rebuild was taken away: it is not kept any more');
      state.stopPreexisting = false;
      save();
    } else if (!state.stopPreexisting && mark !== null && mark !== state.ownStop && state.installStarted !== true) {
      log('a STOP this rebuild did not write is in place: the farm is stopped on purpose, so the rebuild starts nothing and keeps STOP');
      state.stopPreexisting = true;
      save();
    }
  }

  // Work is open and the farm is stopped on purpose. Only the one who stopped it starts it again, and until then nobody
  // records the work: the rebuild is given up as at the drain limit, with nothing started and STOP where it is.
  function stoppedOnPurpose(open) {
    const kept = abandon();
    throw new RebuildError('STOPPED_WITH_OPEN_WORK', `work is open (${open.slice(0, 5).join(', ')}) and the farm is stopped on purpose: the STOP file is in place and this rebuild did not write it, so the rebuild started nothing and left STOP where it is. Nothing was replaced and the campaigns this rebuild paused were resumed${kept.length ? `, except ${kept.map((k) => `${k.id} (${k.why})`).join(', ')}` : ''}. Run npm run rebuild again once the supervisor runs and has recorded the work`);
  }

  // Work is open and no supervisor has held the campaigns for LEASE_SLACK_MS. One look per poll of the drain:
  //  - the farm is stopped on purpose (judgeStop): nothing is started and the rebuild ends (stoppedOnPurpose);
  //  - a supervisor process runs: a long step, or a step that hangs, outlasts its leases. It is waited for as long as
  //    the drain limit allows, and never started over;
  //  - the runtime may be half replaced by an earlier attempt: it is never started as it is ('half-replaced': the caller
  //    has the previous revision put back and started);
  //  - otherwise the supervisor died, or a start failed half way: the runtime is started once, as it is, so that the
  //    supervisor settles the work by its own rules. When no supervisor process runs after twice the start limit, the
  //    rebuild ends and says so, and does not wait out the drain limit for work nobody can finish. When it cannot be
  //    told whether one runs, the drain goes on to its limit, as it did before the rebuild started anything.
  async function unheld(open, settle) {
    judgeStop();
    if (state.stopPreexisting && state.installStarted !== true) stoppedOnPurpose(open);
    const work = `work is open (${open.slice(0, 5).join(', ')})`;
    const note = (line) => { if (now() - settle.noted >= 300_000) { log(line); settle.noted = now(); } };
    const running = await supervisorRuns();
    if (running === true) {
      note(`${work}; a supervisor process is running, but ${unheldFor()} (a long step, or one that hangs): waiting for it`);
      return 'waiting';
    }
    if (state.installStarted === true) return 'half-replaced';
    const after = 'Nothing was replaced, and the campaigns this rebuild paused stay paused. Fix the cause and run npm run rebuild again: it continues here';
    if (settle.startedAt === null) {
      log(`${work} and ${unheldFor()}: starting the runtime as it is`);
      const start = await maintain('Start', { keepStop: false });
      if (start.exitCode !== 0) {
        throw new RebuildError('START_FAILED', `${work} and ${unheldFor()}; starting the runtime failed (deploy.ps1 -Step Start, exit ${start.exitCode}): ${tail(start.stderr).trim()}. ${after}`);
      }
      settle.startedAt = now();
      return 'started';
    }
    // Twice the usual wait, as in the restore: a keeper that was still ending is started again by its task's 5-minute trigger.
    if (now() - settle.startedAt < startTimeoutMs * 2) return 'started';
    if (running === false) {
      throw new RebuildError('SUPERVISOR_NOT_STARTED', `${work}; the supervisor's tasks were started ${minutes(now() - settle.startedAt)} ago, but no supervisor process runs and none has taken the campaigns (supervisor.log says why). ${after}`);
    }
    note(`${work}; the supervisor's tasks were started ${minutes(now() - settle.startedAt)} ago and ${unheldFor()}; whether a supervisor process runs cannot be told here: waiting for one until the drain limit`);
    return 'waiting';
  }

  // The new supervisor holds a lease under the installed commit. Without a campaign that needs a controller there is
  // no lease to prove it, and the scheduled task's own state is what deploy.ps1 reported.
  async function controllerStarted(revision = state.target, timeoutMs = startTimeoutMs) {
    const needed = withStore((store) => store.get("SELECT COUNT(*) AS n FROM campaigns WHERE control IN ('registered', 'paused', 'cancel-requested')").n);
    if (!needed) return;
    const deadline = now() + timeoutMs;
    for (;;) {
      const live = withStore((store) => store.get('SELECT COUNT(*) AS n FROM leases WHERE code_revision = ? AND expires_at > ?', revision, now()).n);
      if (live) { log(`supervisor running ${revision.slice(0, 12)}`); return; }
      if (now() >= deadline) {
        throw new RebuildError('SUPERVISOR_NOT_STARTED', `no supervisor took a lease under ${revision} within ${Math.round(timeoutMs / 60_000)} minutes (supervisor.log says why)`);
      }
      await services.sleep(2_000);
    }
  }

  /**
   * AW-027 (owner, 2026-12-23): a failed rebuild never leaves the farm stopped. Whatever failed after the supervisor was
   * stopped, the state before the rebuild is put back, in the order a rebuild itself uses: a new runtime that may be
   * running is stopped; the previous revision is installed again when the install had begun (the runtime may be half
   * replaced); the tasks are started, with a STOP that was there before kept; the supervisor is seen to hold a lease
   * under the previous revision; and the campaigns this rebuild paused are resumed. The state is filed away as
   * 'rolled-back', so the next `npm run rebuild` starts afresh. The error it returns names what failed and what was
   * restored (`restored: true`).
   * When a step of the restore fails too (`restored: false`), the campaigns keep their pause, the state file stays, and
   * its phase is the step the same command can continue from in the state the restore really left:
   *   'installed'  stopping the new runtime failed: it stays installed, and the command starts it again;
   *   'backed-up'  putting the previous revision back failed: STOP is in place, and the command installs the target again;
   *   'draining'   the previous runtime is whole but its start failed or no supervisor took the campaigns: that start
   *                may have removed STOP and enabled the tasks, and deploy.ps1 installs nothing without STOP, so the
   *                command stops first, backs up again and goes on from there.
   * The error says which of these it is, and the farm watch (farm-watch.mjs) tells the owner within the hour.
   */
  async function restore(failure) {
    const cause = failure instanceof RebuildError ? failure : new RebuildError('REBUILD_FAILED', `the rebuild failed: ${failure?.message ?? failure}`);
    const previous = state.previousRuntime;
    const short = (sha) => String(sha).slice(0, 12);
    log(`failed: ${cause.message}`);
    log(`restoring the state before the rebuild (runtime ${short(previous)})`);
    // What a failed restore leaves and what the same command does next, kept in step with the phase saved below.
    let left = `the new runtime ${short(state.target)} stays installed, and its supervisor may be running or stopped`;
    let next = `it starts ${short(state.target)} again`;
    // What to do, when it is more than running the same command again.
    let advice = null;
    const notRestored = (step, detail) => {
      log(`not restored (${step}: ${detail}); the state file keeps phase '${state.phase}'`);
      return Object.assign(new RebuildError(cause.code, `${cause.message}. Putting back what ran before failed too (${step}: ${detail}): ${left}. The campaigns this rebuild paused stay paused. ${advice ?? `Fix the cause and run npm run rebuild again: ${next}`}`), { restored: false });
    };
    try {
      // The new runtime may be running once its start was tried, and the runtime may be half replaced once its install began.
      const started = reached('installed');
      const replaced = started || state.installStarted === true;
      const stopped = 'THE SUPERVISOR IS STOPPED: STOP is in place and its tasks are disabled';
      const reinstall = `it installs ${short(state.target)} again and goes on`;
      if (!started) {
        left = reached('stopped') ? stopped
          : `${replaced ? 'the runtime may be half replaced' : `the runtime ${short(previous)} is untouched`}, and the supervisor may be stopped or still running`;
        next = replaced ? reinstall : 'it goes on from the step it stopped at';
      }
      // Without the revision that ran before there is nothing to put back: a new runtime that may be running is left alone.
      if (replaced && !SHA.test(previous ?? '')) return notRestored('previous revision', 'the rebuild did not record the revision that ran before');
      if (started) {
        const stop = await maintain('Stop');
        if (stop.exitCode !== 0) return notRestored('deploy.ps1 -Step Stop', `exit ${stop.exitCode}: ${tail(stop.stderr).trim()}`);
        left = stopped;
        next = reinstall;
      } else if (replaced && !existsSync(paths.stop)) {
        // STOP was taken away by hand since the install began, and deploy.ps1 installs nothing without it. Its Stop step
        // writes STOP through the runtime's own CLI, which a half-replaced runtime may not load: then only a hand can
        // put it back, and the message says so. A Stop that has just failed is not tried a second time.
        const stop = cause.code === 'STOP_FAILED' ? null : await maintain('Stop');
        if (!existsSync(paths.stop)) {
          left = 'the runtime may be half replaced, and the STOP file, without which deploy.ps1 installs nothing, is not in place: it was taken away by hand, and the Stop step, which writes it through the runtime\'s own CLI, could not write it again. So nothing was installed; a supervisor that still runs exits when it sees STOP';
          advice = `Create the STOP file by hand (${paths.stop}; what it contains does not matter) and run npm run rebuild again. With STOP in place it can install again: it installs ${short(state.target)} and goes on, or, when the Stop step still fails or work is open, it puts ${short(previous)} back and starts it (then run it once more for ${short(state.target)})`;
          return notRestored('deploy.ps1 -Step Stop', stop ? `exit ${stop.exitCode}: ${tail(stop.stderr).trim()}` : 'it failed, as said above');
        }
        if (stop && stop.exitCode !== 0) return notRestored('deploy.ps1 -Step Stop', `exit ${stop.exitCode}: ${tail(stop.stderr).trim()}`);
        left = stopped;
      }
      if (replaced) {
        // Whatever happens next, a later run of the same command installs the target again.
        if (started) { state.phase = 'backed-up'; save(); }
        const install = await maintain('Install', { sha: previous, main: state.trustedMain });
        if (install.exitCode !== 0) return notRestored('deploy.ps1 -Step Install of the previous revision', `exit ${install.exitCode}: ${tail(install.stderr).trim()}`);
        const head = (await git('restore', ['rev-parse', 'HEAD'], paths.runtime)).stdout.trim();
        if (head !== previous) return notRestored('check', `the runtime is at ${head || 'no commit'}, not ${previous}`);
      }
      // From here the runtime is the previous one, whole. The start below may remove STOP and enable the tasks, so the
      // phase goes back to the one that stops first: a later run of the same command never meets an install without STOP.
      state.phase = 'draining';
      state.stopWritten = false;
      state.installStarted = false;
      save();
      left = `the runtime ${short(previous)} is whole again, but starting its tasks failed: STOP may be gone and the supervisor may or may not be running`;
      next = `it stops the supervisor again and goes on towards ${short(state.target)}`;
      const start = await maintain('Start', { keepStop: state.stopPreexisting });
      if (start.exitCode !== 0) return notRestored('deploy.ps1 -Step Start', `exit ${start.exitCode}: ${tail(start.stderr).trim()}`);
      left = state.stopPreexisting ? `the runtime ${short(previous)} is whole again and the STOP that was there before is kept, but the campaigns could not be resumed`
        : `the runtime ${short(previous)} is whole again, STOP is removed and its tasks were started, but the supervisor was not seen to take the campaigns`;
      // Twice the usual wait: a keeper that was still ending is started again by its task's 5-minute trigger.
      if (!state.stopPreexisting) await controllerStarted(previous, startTimeoutMs * 2);
      const outcome = withStore(resumeOwn, { readOnly: false });
      state.phase = 'rolled-back';
      state.failure = { code: cause.code, message: cause.message };
      state.result = outcome;
      state.finishedAt = new Date(now()).toISOString();
      save();
      renameSync(paths.state, join(paths.dir, state.id, 'state.json'));
      const kept = outcome.kept.length ? `, except ${outcome.kept.map((k) => `${k.id} (${k.why})`).join(', ')}` : '';
      return Object.assign(new RebuildError(cause.code, `${cause.message}. The state before the rebuild was restored: the runtime ${short(previous)} is started again${state.stopPreexisting ? ' (the STOP that was there before is kept)' : ''} and the campaigns this rebuild paused were resumed${kept}. Nothing of ${short(state.target)} is installed; fix the cause and run npm run rebuild again`), { restored: true });
    } catch (error) {
      return notRestored(error.code ?? 'restore', error.message);
    }
  }
}

// One maintenance session at a time: the installation's runtime maintenance lock, which any session maintaining the runtime
// holds. Only a lock this command left behind with a process that no longer exists is taken over: its state file says
// where it stopped, and this invocation continues from there. Another session's lock is never removed.
const LOCK_OWNER = 'aiworks rebuild';
// Open guards stay reachable here until released. A guard referenced only by a suspended rebuild could otherwise be
// garbage collected while that rebuild awaits, and finalizing its connection would release the OS lock early.
const heldGuards = new Set();
function acquireLock(paths, services, now) {
  // Keep an OS-backed SQLite write lock for the entire invocation, including token cleanup. Unlike another PID file,
  // this guard is released by the OS after a crash; it never needs a racy stale-file takeover of its own. Keep this
  // database at a stable path and never unlink it, or concurrent connections could lock different files.
  const guard = new DatabaseSync(join(paths.dir, 'maintenance-guard.db'));
  try {
    guard.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    heldGuards.add(guard);
  } catch (error) {
    guard.close();
    if (error.errcode === 5 || error.errcode === 6) {
      throw new RebuildError('REBUILD_IN_PROGRESS', 'another rebuild holds the maintenance guard; nothing was changed');
    }
    throw error;
  }
  const token = randomBytes(8).toString('hex');
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(paths.lock, 'wx');
        try { writeSync(fd, JSON.stringify({ owner: LOCK_OWNER, pid: process.pid, token, at: new Date(now()).toISOString() })); } finally { closeSync(fd); }
        return () => {
          try { if (readJson(paths.lock)?.token === token) rmSync(paths.lock, { force: true }); }
          finally { heldGuards.delete(guard); guard.close(); }
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const holder = readJson(paths.lock);
        if (holder?.owner !== LOCK_OWNER || !Number.isSafeInteger(holder.pid)) {
          throw new RebuildError('MAINTENANCE_IN_PROGRESS', `another session holds the runtime maintenance lock ${paths.lock}; nothing was changed. Run npm run rebuild again once that session has finished and released it`);
        }
        if (holder.pid === process.pid || services.processAlive(holder.pid)) {
          throw new RebuildError('REBUILD_IN_PROGRESS', `another rebuild (pid ${holder.pid}, since ${holder.at}) is maintaining this installation; nothing was changed`);
        }
        rmSync(paths.lock, { force: true });
      }
    }
    throw new RebuildError('REBUILD_IN_PROGRESS', 'the maintenance lock could not be taken; nothing was changed');
  } catch (error) {
    heldGuards.delete(guard);
    guard.close();
    throw error;
  }
}
