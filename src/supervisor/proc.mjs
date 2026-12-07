// AIWorks process and file primitives shared by the controller and the detached runner.
import { execFile, spawnSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEVELOPMENT_ENV } from './development-policy.mjs';
import { stopCursorWsl, stopCursorWslAsync } from './adapters/cursor-wsl.mjs';

export const WINDOWS_PROCESS_HELPER = fileURLToPath(new URL('./windows-process.ps1', import.meta.url));
export const POWERSHELL = process.platform === 'win32'
  ? `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : null;
const retrySleep = new Int32Array(new SharedArrayBuffer(4));

/**
 * Durable replace: write a temp file, fsync it, then rename over the target. A transient Windows denial is
 * retried (`retries` x 20 ms, blocking); periodic writes that can simply skip a beat pass `retries: 0`.
 */
export function writeAtomic(path, text, { retries = 50 } = {}) {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w');
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  for (let attempt = 0; ; attempt++) {
    try { renameSync(tmp, path); return; }
    catch (error) {
      // Windows readers/scanners can briefly deny replacement; never remove the old durable receipt.
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= retries) throw error;
      Atomics.wait(retrySleep, 0, 0, 20);
    }
  }
}

/**
 * A worker never inherits the supervisor's own Claude Code session variables (for example when the supervisor was
 * started from inside a Claude Code terminal); only the variables the controller put in the spec are added.
 */
// Nor a deploy command's server credentials or its PROD permit (deploy-env.mjs): only a build implementer's runner sets
// those, for that one run.
const NOT_INHERITED = /^(CLAUDE_CODE_|CLAUDECODE$|ELMA_(TEST|PROD|DEV2)_(ADMIN_EMAIL|ADMIN_PASSWORD|TOKEN|CREDENTIAL_HOST|SSH_LOGIN|SSH_PASS)$|DEPLOY_ALLOW_PROD$)/i;
export const workerEnv = (inherited, specEnv) => ({
  ...Object.fromEntries(Object.entries(inherited).filter(([key]) => !NOT_INHERITED.test(key))),
  ...(specEnv ?? {}),
  ...DEVELOPMENT_ENV,
});

export function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function readTextIfExists(path, maxBytes = 4 * 1024 * 1024) {
  if (!existsSync(path)) return '';
  const text = readFileSync(path, 'utf8');
  return text.length > maxBytes ? text.slice(-maxBytes) : text;
}

function runPowerShell(args, timeout) {
  return new Promise((resolve) => execFile(POWERSHELL, args, { encoding: 'utf8', windowsHide: true, timeout },
    (error, stdout) => resolve(error ? null : stdout.trim())));
}

export async function processCreationTime(pid) {
  if (!POWERSHELL || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const value = await runPowerShell(['-NoProfile', '-NonInteractive', '-Command',
    `[Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc().ToString()`], 10_000);
  return /^\d+$/.test(value ?? '') ? value : null;
}

/** PowerShell arguments that run the helper script at `script` with `params` (undefined ones left out), each quoted. */
export function helperArgs(script, params) {
  const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'";
  const command = `& ([scriptblock]::Create([IO.File]::ReadAllText(${quote(script)})))` +
    Object.entries(params).filter(([, value]) => value !== undefined).map(([key, value]) => ` -${key} ${quote(value)}`).join('');
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
}

export function windowsHelperArgs(mode, jobName, { runDir, pid, creationTime, priorityClass, waitMs } = {}) {
  return helperArgs(WINDOWS_PROCESS_HELPER, { Mode: mode, JobName: jobName, RunDir: runDir, RunnerPid: pid, CreationTime: creationTime, PriorityClass: priorityClass, WaitMs: waitMs });
}

/**
 * How long an asynchronous drain or stop waits for its job's terminated processes to be signaled, and the helper's whole
 * bound beside its own start. On an oversubscribed host a terminated browser's rundown took from seconds to several minutes
 * at low priority, and mostly under 10 s once its processes were raised (2026-11-06). The blocking stopOwnedRun keeps the helper's 10 s wait so it never holds an event loop longer.
 */
const ASYNC_STOP_WAIT_MS = 60_000;
export const ASYNC_STOP_MS = ASYNC_STOP_WAIT_MS + 30_000;

/** The name runner.mjs gives its Windows job: `Local\aiworks-supervisor-<uuid>`. */
export const JOB_NAME = /^(?:Local\\aiworks-supervisor-[0-9a-f-]{36}|Global\\aiworks-gate-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** An exact process-handle query: inability to inspect is never proof of death. */
export async function gateProcessIdentity(identity) {
  if (!POWERSHELL || !Number.isSafeInteger(identity?.pid) || !/^[1-9]\d*$/.test(identity?.creationTime ?? '')) return 'ownership-unavailable';
  return await runPowerShell(windowsHelperArgs('Identity', '', identity), 30_000) ?? 'ownership-unavailable';
}

/** A copied environment context is insufficient: the caller must belong to the exact live owning job. */
export async function gateJobMember(identity, jobName) {
  if (!POWERSHELL || !JOB_NAME.test(jobName ?? '')) return false;
  return await runPowerShell(windowsHelperArgs('Member', jobName, identity), 30_000) === 'member';
}

/**
 * Whether a run's runner.json names its complete custody identity: the runner's pid, its Windows creation time and its
 * job, which runner.mjs writes only once the worker is inside that job. Its first runner.json, `{ pid, startedAt }`, is not.
 */
export function runnerIdentified(runner) {
  return runner?.containment === 'windows-job-v1' && Number.isSafeInteger(runner.pid) && runner.pid > 0
    && typeof runner.jobName === 'string' && JOB_NAME.test(runner.jobName)
    && typeof runner.creationTime === 'string' && /^[1-9]\d*$/.test(runner.creationTime);
}

function jobCommand(mode, jobName, identity) {
  if (!POWERSHELL || !JOB_NAME.test(jobName ?? '')) return 'ownership-unavailable';
  const out = spawnSync(POWERSHELL, windowsHelperArgs(mode, jobName, identity),
  { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return out.status === 0 ? out.stdout.trim() : 'stop-failed';
}

/** Wait for the entire job to stop before publishing output or replacing its workspace. */
export async function drainJob(jobName) {
  if (!POWERSHELL || !JOB_NAME.test(jobName ?? '')) return 'ownership-unavailable';
  return await runPowerShell(windowsHelperArgs('Drain', jobName, { waitMs: ASYNC_STOP_WAIT_MS }), ASYNC_STOP_MS) ?? 'stop-failed';
}

/** Compare the creation time on an open process handle, never a PID/image guess. */
export function stopOwnedRun(runner) {
  if (runner?.containment !== 'windows-job-v1' || !Number.isSafeInteger(runner.pid) || runner.pid <= 0 ||
      !/^\d+$/.test(runner.creationTime ?? '')) return 'ownership-unavailable';
  const stopped = jobCommand('Stop', runner.jobName, { pid: runner.pid, creationTime: runner.creationTime });
  return runner.externalContainment && ['stopped', 'not-running'].includes(stopped)
    ? stopCursorWsl(runner.externalContainment) : stopped;
}

/** stopOwnedRun without blocking the event loop (the controller's bounded reads, aiworks#140). Same answers. */
export async function stopOwnedRunAsync(runner) {
  if (!runnerIdentified(runner) || !POWERSHELL) return 'ownership-unavailable';
  const stopped = await runPowerShell(windowsHelperArgs('Stop', runner.jobName, { pid: runner.pid, creationTime: runner.creationTime, waitMs: ASYNC_STOP_WAIT_MS }),
    ASYNC_STOP_MS) ?? 'stop-failed';
  return runner.externalContainment && ['stopped', 'not-running'].includes(stopped)
    ? await stopCursorWslAsync(runner.externalContainment) : stopped;
}
