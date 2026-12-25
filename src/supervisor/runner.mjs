#!/usr/bin/env node
// The runner owns a noninheritable Windows job handle; its death kills every worker descendant.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { drainJob, processCreationTime, POWERSHELL, windowsHelperArgs, workerEnv, writeAtomic } from './proc.mjs';
import { stopCursorWslAsync } from './adapters/cursor-wsl.mjs';
import { redactRun, resolveDeployEnv } from './deploy-env.mjs';
import { tokenStoreFrom } from './token-store.mjs';

const runDir = process.argv[2];
if (!runDir) process.exit(2);
const file = (name) => join(runDir, name);
// The controller discards runner stdio, so record why a runner died before exiting as Node would.
process.on('uncaughtException', (error) => {
  try { appendFileSync(file('runner-error.log'), `${new Date().toISOString()} ${error?.code ?? ''} ${error?.stack ?? error}\n`); } catch { /* best effort */ }
  process.exit(1);
});
try { openSync(file('run.lock'), 'wx'); } catch { process.exit(3); }
const spec = JSON.parse(readFileSync(file('spec.json'), 'utf8'));
const startedAt = Date.now();
const external = spec.externalContainment ? { externalContainment: spec.externalContainment } : {};
writeAtomic(file('runner.json'), JSON.stringify({ pid: process.pid, startedAt, ...external }));
// A reader, scanner or indexer holding `heartbeat` makes the Windows rename fail (EPERM). Skip that beat
// without retrying: the next one follows within heartbeatMs, and the controller only declares a run lost
// after staleMs without any beat. Throwing here killed the runner, its job and the worker (historical regression).
const beat = () => {
  try { writeAtomic(file('heartbeat'), String(Date.now()), { retries: 0 }); } catch { /* missed beat */ }
};
beat();
const heartbeat = setInterval(beat, spec.heartbeatMs);
const jobName = `Local\\aiworks-supervisor-${randomUUID()}`;
let finished = false;
let attached = false;
let outcome = null;
// A build implementer's deploy environment (deploy-env.mjs): its values live only in this process and the worker's.
let deploy = null;

async function finish(failure) {
  if (finished) return;
  finished = true;
  // A failed drain leaves no consumable result. Exiting closes our handle as a final kill safeguard.
  if (attached && await drainJob(jobName) !== 'stopped') process.exit(4);
  if (spec.externalContainment && await stopCursorWslAsync(spec.externalContainment) !== 'stopped') process.exit(4);
  clearInterval(heartbeat);
  // The worker has ended: its output, Claude's transcript and every other file of the run lose the deploy values
  // before the controller reads any of them (it waits for result.json).
  const redaction = deploy?.secrets.length ? redactRun({ runDir, secrets: deploy.secrets, env: deploy.workerEnv,
    sessionId: spec.deployEnv.sessionId }) : null;
  // `attached: false` is the durable proof that no worker started: the helper creates it only after reporting ready.
  writeAtomic(file('result.json'), JSON.stringify({ ...(failure ?? outcome ?? { spawnError: 'containment-helper-failed' }),
    containment: 'windows-job-v1', containmentStopped: true, attached, startedAt, endedAt: Date.now(),
    ...(redaction ? { deployEnvRedaction: redaction } : {}),
    ...(spec.externalContainment ? { externalContainmentStopped: true, externalNonce: spec.externalContainment.nonce } : {}) }));
  process.exit(0);
}

if (!POWERSHELL) finish({ spawnError: 'Windows Job Object containment required' });
const creationTime = await processCreationTime(process.pid);
if (!creationTime) finish({ spawnError: 'runner-process-identity-unavailable' });
const env = workerEnv(process.env, spec.env);
if (spec.deployEnv) {
  // Resolved just before the worker starts. A refusal names its code only, never a reference's value.
  try {
    const resolved = resolveDeployEnv(spec.deployEnv, tokenStoreFrom(spec.deployEnv.credentialStore));
    Object.assign(env, resolved.env);
    deploy = { secrets: resolved.secrets, workerEnv: env };
  } catch (error) {
    await finish({ spawnError: /^WEB_DEPLOY_ENV_[A-Z_]+$/.test(error?.code ?? '') ? error.code : 'WEB_DEPLOY_ENV_UNRESOLVED' });
  }
}
// A base fetch (adapters/git.mjs execContained) names its job before the helper that starts the command exists, so no
// moment is left in which its command runs and nothing says in which job.
if (spec.jobRecord) writeAtomic(file('job.json'), JSON.stringify({ pid: process.pid, startedAt, creationTime, jobName, containment: 'windows-job-v1' }));
const helper = spawn(POWERSHELL, windowsHelperArgs('Run', jobName, { runDir, pid: process.pid, creationTime }),
{ windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env });
helper.on('error', () => finish({ spawnError: 'containment-helper-unavailable' }));
createInterface({ input: helper.stdout }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.ready === true && message.creationTime === creationTime) {
    attached = true;
    writeAtomic(file('runner.json'), JSON.stringify({ pid: process.pid, startedAt, creationTime: message.creationTime,
      jobName, containment: 'windows-job-v1', ...external }));
  } else if (message.outcome) outcome = message.outcome;
});
helper.on('close', (code) => finish(code === 0 && attached ? null : { spawnError: 'containment-helper-failed' }));
