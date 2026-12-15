// aiworks#61, AW-026: a repository whose tests must run on one test host. config.json `checkServices[].projects["owner/
// repo"].required: true` names that host. For such a repository the local gate proves nothing: a head is verified, and
// a refreshed merge result is merged, only on a pass receipt of the required host bound to that exact commit and tree.
//
// The controller asks for a receipt by a journal record of its own (REQUESTED { task, service, sha, project, path,
// purpose, attempt }); the authorized check-service caller (check-service-caller.mjs), which reads its services from the
// controller's own config.json and never from a worker's file or environment, offers that commit to the service and
// records its answer as `check-service-result` with the receipt fields: profile, command (the argv of the step that
// counted), commitSha, tree, and origin (the digest of the service's address and pinned CA certificate). Device identity
// is the configured service name plus that CA. receiptProblem judges a receipt against exactly what is to be proved.
// hostDecision says what a step waiting on the host does now; every wait is bounded (AW-017).
// Fail closed: a repository an entry marks as required stays required when that entry is switched off, malformed or
// shared with another entry; its host is then unusable, nothing counts, and its steps end as not done after the bound.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { FULL_GATE_WORDS, requiredRepositories } from './check-services.mjs';

/** The controller's request for a receipt of one commit from the required test host. */
export const REQUESTED = 'check-service-requested';
// The caller's result record (check-service-caller.mjs RESULT); kept here as text so this module imports no caller.
const RESULT = 'check-service-result';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/**
 * The test host config.json requires for `repository` (`<owner>/<repository>`), or null when none does: the service,
 * with a relative caFile read from `base` (the supervisor data folder), or, when the entry that requires it cannot be
 * used (check-services.mjs requiredRepositories), { name, unusable, projects: {} }, whose steps wait and end as not done.
 */
export function requiredService(config, repository, base = process.cwd()) {
  const repo = String(repository ?? '').toLowerCase();
  if (!repo) return null;
  const mark = requiredRepositories(config).get(repo);
  if (!mark) return null;
  if (!mark.service) return { name: mark.name, unusable: mark.problem, projects: {} };
  return isAbsolute(mark.service.caFile) ? mark.service : { ...mark.service, caFile: resolve(base, mark.service.caFile) };
}

/** The digest of a service's address and pinned CA certificate, or null when that certificate cannot be read. */
export function serviceOrigin(service) {
  let ca;
  try { ca = readFileSync(service.caFile); } catch { return null; }
  return sha256(`${service.baseUrl}\n${sha256(ca)}`);
}

/** What a pass receipt of `sha` with `tree` from the required `service` of `repository` must name (receiptProblem). */
export function expectedReceipt(service, repository, { sha, tree }) {
  const project = service.projects[String(repository).toLowerCase()];
  return { service: service.name, origin: serviceOrigin(service), projectId: project?.projectId ?? null, profile: project?.profile ?? null,
    sha, tree, command: project?.gate ?? FULL_GATE_WORDS };
}

const endsWith = (argv, words) => Array.isArray(argv) && Array.isArray(words) && words.length > 0 && argv.length >= words.length
  && words.every((word, at) => argv[argv.length - words.length + at] === word);

// Whether the receipt is about exactly what is to be proved, whatever its verdict.
function identityProblem(receipt, expected) {
  if (!receipt || typeof receipt !== 'object') return 'no result from the test host yet';
  if (receipt.service !== expected.service) return `the result comes from check service ${receipt.service}, not the required ${expected.service}`;
  if (!expected.origin) return `the pinned certificate of ${expected.service} cannot be read here`;
  if (receipt.origin !== expected.origin) return `the result comes from another address or certificate than the one configured for ${expected.service}`;
  if (receipt.project !== expected.projectId || receipt.profile !== expected.profile) return 'the result names another project or profile';
  if (!expected.sha || receipt.sha !== expected.sha || receipt.commitSha !== expected.sha) return 'the result is of another commit';
  if (!expected.tree || receipt.tree !== expected.tree) return 'the result is of another tree';
  return null;
}

/**
 * Why `receipt` (a `check-service-result` detail) is not a pass of the required test host for exactly
 * `{ service, origin, projectId, profile, sha, tree, command }`, or null when it is: the same service name and origin
 * (address and CA), project and profile, the requested commit checked out as that commit, the tree to be proved, a
 * `passed` state with exit code 0, and the counted step's argv ending in the full gate words `command`. Pure.
 */
export function receiptProblem(receipt, expected) {
  const identity = identityProblem(receipt, expected);
  if (identity) return identity;
  if (receipt.state !== 'passed' || receipt.exitCode !== 0) return `the full gate did not pass there (${receipt.state ?? 'no state'}): ${receipt.summary ?? 'no summary'}`;
  if (!endsWith(receipt.command, expected.command)) return 'the result counts another command than the full gate';
  return null;
}

/**
 * What one receipt means for the step that waits on it: { passed: true }; { failed } for a counted test failure of
 * exactly what is to be proved (it goes to repair); or { waiting } for no result or one that does not count (no answer,
 * an environment failure, another service, commit, tree or command), which asks the host again.
 */
export function receiptOutcome(receipt, expected) {
  const problem = receiptProblem(receipt, expected);
  if (!problem) return { passed: true };
  return !identityProblem(receipt, expected) && receipt.state === 'test_failure' ? { failed: problem } : { waiting: problem };
}

/** The newest result the caller recorded for `sha` from `service` in this campaign, with its time (`at`), or null. */
export function latestReceipt(store, campaignId, service, sha) {
  const row = store.get(`SELECT at, detail FROM journal WHERE campaign_id = ? AND kind = ? AND json_extract(detail, '$.service') = ?
    AND json_extract(detail, '$.sha') = ? ORDER BY seq DESC LIMIT 1`, campaignId, RESULT, service, sha);
  return row?.detail && typeof row.detail === 'object' ? { ...row.detail, at: row.at } : null;
}

/** The controller's requests for `sha` from `service` in this campaign, oldest first: [{ at, detail }]. */
export function requestsOf(store, campaignId, service, sha) {
  return store.all(`SELECT at, detail FROM journal WHERE campaign_id = ? AND kind = ? AND json_extract(detail, '$.service') = ?
    AND json_extract(detail, '$.sha') = ? ORDER BY seq`, campaignId, REQUESTED, service, sha);
}

/** The first request of one verify operation, for status: { at, detail } or null. */
export function firstRequest(store, campaignId, operation) {
  return store.get(`SELECT at, detail FROM journal WHERE campaign_id = ? AND kind = ? AND json_extract(detail, '$.operation') = ?
    ORDER BY seq LIMIT 1`, campaignId, REQUESTED, operation) ?? null;
}

/** The longest pause between two attempts that got an answer which did not count. */
export const HOST_BACKOFF_MAX_MS = 60 * 60_000;
/** The pause after an answer to `attempt` that did not count: `recheckMs`, doubling per attempt, at most HOST_BACKOFF_MAX_MS. */
export const backoffMs = (attempt, recheckMs) => Math.min(recheckMs * 2 ** Math.min(Math.max(attempt - 1, 0), 20), HOST_BACKOFF_MAX_MS);
const attemptOf = (detail) => (Number.isSafeInteger(detail?.attempt) && detail.attempt > 0 ? detail.attempt : 1);

/**
 * What one step waiting on the required test host `host` does now, for commit `sha` with `tree` (AW-026):
 * { passed, receipt } on its pass receipt; { failed, receipt } on a counted test failure of exactly that commit and tree;
 * { notDone } once its own wait is `limitMs` old without either and the campaign is not paused; otherwise
 * { waiting, request }, `request` being the attempt to record now as a REQUESTED record, or null.
 * The step's own wait is its series of requests (`series(detail)`: one verify operation, one merge of a head, one
 * refresh), which starts at `since` or else at its first request. A step that has asked nothing yet asks at once: a new
 * attempt, or the attempt still in flight when the last one has no answer yet, so no second job runs beside it. Later
 * attempts follow only an answer that did not count, after backoffMs, so a whole wait asks at most about 30 times.
 * Attempts are numbered per service and commit (the caller keys each job by its attempt). An unusable host is asked
 * nothing it could answer (its requests carry `unusable`, which the caller skips) and nothing of it counts. Reads only.
 */
export function hostDecision(store, { campaignId, host, repository, sha, tree, series = () => true, since = null, now, paused = false, recheckMs, limitMs }) {
  const receipt = host.unusable ? null : latestReceipt(store, campaignId, host.name, sha);
  const outcome = host.unusable ? { waiting: `the required test host ${host.name} cannot be used: ${host.unusable}` }
    : receiptOutcome(receipt, expectedReceipt(host, repository, { sha, tree }));
  if (outcome.passed) return { passed: true, receipt };
  if (outcome.failed) return { failed: outcome.failed, receipt };
  const requests = requestsOf(store, campaignId, host.name, sha);
  const own = requests.filter((row) => series(row.detail ?? {}) && (since === null || row.at >= since));
  const start = since ?? own[0]?.at ?? null;
  if (start !== null && now - start >= limitMs && !paused) {
    return { notDone: `no progress: waited ${limitMs / 3600_000} hours for the required test host ${host.name}; last: ${outcome.waiting}` };
  }
  const last = requests.at(-1);
  const asked = last ? attemptOf(last.detail) : 0, told = receipt ? attemptOf(receipt) : 0;
  const answered = told > 0 && told >= asked;
  let request = null;
  if (!own.length) request = !last || answered ? Math.max(asked, told) + 1 : asked;
  else if (answered && now >= receipt.at + backoffMs(asked, recheckMs)) request = Math.max(asked, told) + 1;
  return { waiting: outcome.waiting, request };
}

/** The REQUESTED record of one attempt (hostDecision), as the check-service caller reads it. */
export function requestRecord(host, repository, { task, sha, path, purpose, attempt, operation = null }) {
  return { task, service: host.name, sha, project: host.projects?.[String(repository).toLowerCase()]?.projectId ?? null, path: path ?? null,
    purpose, attempt, ...(operation ? { operation } : {}), ...(host.unusable ? { unusable: host.unusable } : {}) };
}

/**
 * A counted receipt as the verification's gate (`value.gate`), in the shape fullCheckPassed, gateHeadProblem and
 * codeEvidence read: the exit, a summary made only of the service's test counts (never its own words), the commit on a
 * clean checkout, and the counted command. `host` names where it ran; nothing of it goes to the test result cache.
 */
export function receiptGate(receipt) {
  const counts = receipt.counts && typeof receipt.counts === 'object' ? receipt.counts : {};
  const lines = ['tests', 'pass', 'fail'].filter((name) => Number.isSafeInteger(counts[name])).map((name) => `# ${name} ${counts[name]}`);
  return { exit: receipt.state === 'passed' && receipt.exitCode === 0 ? '0' : String(receipt.exitCode ?? 1), summary: lines.length ? lines.join('\n') : null,
    exited: null, head: { sha: receipt.commitSha ?? null, clean: true }, command: Array.isArray(receipt.command) ? [...receipt.command] : null,
    host: { service: receipt.service, origin: receipt.origin, jobId: receipt.jobId ?? null, tree: receipt.tree, profile: receipt.profile } };
}

/**
 * Why the merge gate must not merge `tree` into a repository with a required test host, or null: null for a repository
 * without one; otherwise the newest receipt for `sha` (the verified head, or the refreshed merge commit whose tree is
 * merged) must be a pass of exactly that commit and tree (receiptProblem). The reason names the test host, so the
 * dashboard shows it as the `test-host` wait.
 */
export function mergeReceiptProblem(store, config, base, { campaignId, repository, sha, tree }) {
  const service = requiredService(config, repository, base);
  if (!service) return null;
  if (service.unusable) return `test host ${service.name} cannot be used: ${service.unusable}`;
  const problem = receiptProblem(latestReceipt(store, campaignId, service.name, sha ?? ''), expectedReceipt(service, repository, { sha, tree }));
  return problem ? `test host ${service.name} has not passed the exact tree to be merged: ${problem}` : null;
}
