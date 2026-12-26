// AIWorks GitHub adapter through the existing authenticated gh CLI. No GitHub Actions,
// no new identity. Creation calls are preceded by a lookup so a retry after an unknown
// outcome reconciles instead of duplicating (no exactly-once promise).
// Every call is REST (gh api), never GraphQL: the account's GraphQL quota is shared with the
// dashboard and other tools, and a spent quota must not stall publication (AIWorks).
import { readFileSync, writeFileSync } from 'node:fs';
import { assertNoWorkflowChange, assertPublicationHistory, exec, execBounded } from './git.mjs';
import { assertPublishable, redactPrivateHosts } from '../../shared/public-text.mjs';

// The bound of one asynchronous read (restAsync) when its caller gives none, as the blocking reads have.
const READ_MS = 30_000;
const MAX_ANSWER = 64 * 1024 * 1024;

/** GitHub refused a call for a rate limit. `resetAt` (epoch ms) is when it allows calls again, or null if it did not say. */
export class RateLimitError extends Error {
  constructor(message, resetAt) { super(message); this.name = 'RateLimitError'; this.resetAt = resetAt; }
}

/** Split `gh api --include` output into status, lower-cased headers and body. Output without a status line is all body. */
export function parseResponse(stdout) {
  const text = String(stdout ?? '');
  if (!/^HTTP\/\S+ \d{3}/.test(text)) return { status: null, headers: {}, body: text };
  const end = /\r?\n\r?\n/.exec(text);
  const head = end ? text.slice(0, end.index) : text;
  const [statusLine, ...lines] = head.split(/\r?\n/);
  const headers = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(/ (\d{3})/.exec(statusLine)[1]), headers, body: end ? text.slice(end.index + end[0].length) : '' };
}

/** Reset time (epoch ms) of a rate-limit refusal, null when GitHub gave none, or undefined when it is not one. */
export function rateLimitReset({ status, headers, body }, stderr = '', now = Date.now()) {
  const retryAfter = headers['retry-after'] === undefined ? NaN : Number(headers['retry-after']);
  const limited = status === 429 || ((status === 403 || status === null) &&
    (headers['x-ratelimit-remaining'] === '0' || Number.isFinite(retryAfter) || /rate limit/i.test(`${body} ${stderr}`)));
  if (!limited) return undefined;
  if (Number.isFinite(retryAfter)) return now + retryAfter * 1000;
  const reset = Number(headers['x-ratelimit-reset']);
  return Number.isFinite(reset) && reset > 0 ? reset * 1000 : null;
}

/**
 * One REST call; returns the parsed JSON body or throws (RateLimitError for a rate-limit refusal). A write also needs
 * `local` ({ git, repoPath, base, head }) when it publishes code (a pull request or a merge): the change must not touch
 * .github/workflows. Comments and issue updates change no code and need none. Every write goes through here, so this is
 * where private addresses and local host names leave its text (publicFields): a new caller is covered without asking for it.
 */
export function rest(gh, what, args, { timeoutMs, local } = {}) {
  const { method, route } = requestScope(args);
  let sent = args;
  if (!['GET', 'HEAD'].includes(method)) {
    const repository = /^repos\/([^/]+\/[^/]+)\//.exec(route ?? '')?.[1];
    // The Actions setting is not read and never blocks a write (owner directive 2 November 2026); the ban is this allow-list.
    // Only existing delivery operations may write. No Actions, Codespaces,
    // packages, billing, plan changes, repository settings or resource provisioning.
    const deliveryWrite = method === 'POST' && /^repos\/[^/]+\/[^/]+\/(?:pulls|issues\/[1-9]\d*\/comments)$/.test(route ?? '') ||
      method === 'PATCH' && /^repos\/[^/]+\/[^/]+\/issues\/[1-9]\d*$/.test(route ?? '') ||
      method === 'PUT' && /^repos\/[^/]+\/[^/]+\/pulls\/[1-9]\d*\/merge$/.test(route ?? '');
    if (!repository || !deliveryWrite) {
      throw developmentRefusal('only pull requests, issue comments, issue updates and authorized merges may write to GitHub');
    }
    // A pull request or merge publishes code: it must not add or change a workflow file (comments and issue updates need no check).
    if (method === 'PUT' || method === 'POST' && /\/pulls$/.test(route)) {
      assertPublicationHistory(local ?? {});
      assertNoWorkflowChange(local ?? {});
    }
    sent = publicFields(args);
  }
  return answer(what, exec(gh, ['api', '--include', ...sent], { timeoutMs }));
}

// Fields GitHub reads as an identifier or a fixed word, never as text: changing one would change what the call does.
const IDENTIFIER_FIELDS = new Set(['head', 'base', 'sha', 'state', 'state_reason', 'merge_method']);

/**
 * The arguments of a write with every text field passed through redactPrivateHosts (#158). The publication checks refuse
 * a text before this point; an address alone never refuses one, since that would stall a delivery over ordinary prose.
 * A field read from a file (`body=@file`) has that file rewritten: it is the caller's send buffer, not a record.
 */
function publicFields(args) {
  const sent = [...args];
  for (let index = 0; index < sent.length; index++) {
    const flag = sent[index];
    if (!['--method', '-X', '-f', '-F', '--field', '--raw-field'].includes(flag)) continue;
    const field = sent[++index], at = field.indexOf('='), name = field.slice(0, at), value = field.slice(at + 1);
    if (flag === '--method' || flag === '-X' || IDENTIFIER_FIELDS.has(name)) continue;
    if (at < 1) throw developmentRefusal('a GitHub write field must be name=value');
    if (['-F', '--field'].includes(flag) && value.startsWith('@')) {
      const text = readFileSync(value.slice(1), 'utf8'), shown = redactPrivateHosts(text);
      if (shown !== text) writeFileSync(value.slice(1), shown, 'utf8');
    } else sent[index] = `${name}=${redactPrivateHosts(value)}`;
  }
  return sent;
}

/**
 * One REST read that never blocks the event loop (aiworks#119): rest's request rules, answer and errors, run through
 * execBounded, so the lease timer keeps running while GitHub answers, and past `timeoutMs` gh and every process it
 * started are stopped and the read fails with code ETIMEDOUT. Only GET and HEAD: every write stays blocking (rest), inside
 * its caller's fence. With `gate` ({ silent }), one read that ran out of time marks GitHub silent, and each later read
 * through the same gate fails at once with code GITHUB_SILENT, without starting gh: a pass waits on a silent GitHub once.
 */
export async function restAsync(gh, what, args, { timeoutMs = READ_MS, gate = null } = {}) {
  if (!['GET', 'HEAD'].includes(requestScope(args).method)) throw developmentRefusal('an asynchronous GitHub call only reads');
  if (gate?.silent) throw Object.assign(new Error(`${what} skipped: GitHub did not answer an earlier read of this pass in time`), { status: null, code: 'GITHUB_SILENT' });
  const out = await execBounded(gh, ['api', '--include', ...args], { timeoutMs, maxBytes: MAX_ANSWER });
  if (out.error === 'ETIMEDOUT' && gate) gate.silent = true;
  // A tree not shown stopped (execBounded `contained: false`) is noted on the gate for its pass to log.
  if (out.contained === false && gate) gate.uncontained = true;
  return answer(what, out);
}

/** The parsed JSON body of one gh api call, or the error it reports (RateLimitError for a rate-limit refusal). */
function answer(what, out) {
  const response = parseResponse(out.stdout);
  if (!out.ok) {
    const message = `${what} failed: ${out.stderr || out.error || response.body}`.slice(0, 500);
    const resetAt = rateLimitReset(response, out.stderr);
    if (resetAt !== undefined) throw new RateLimitError(message, resetAt);
    const status = response.status ?? Number(/\(HTTP (\d{3})\)/.exec(out.stderr ?? '')?.[1] ?? NaN);
    throw Object.assign(new Error(message), { status: Number.isInteger(status) ? status : null, ...(out.error ? { code: out.error } : {}) });
  }
  return JSON.parse(response.body || 'null');
}

/**
 * A read written once as a generator that yields each REST call as [what, args, options] and receives its body, or has
 * the call's error thrown in at that point. readBlocking runs it with rest (publication, the merge gate's checks, the CLI),
 * readBounded with restAsync (the controller tick's polling reads, aiworks#119): the same calls, answers and errors.
 */
function readBlocking(steps, gh) {
  for (let step = steps.next(); ;) {
    if (step.done) return step.value;
    let body, failure, failed = false;
    try { body = rest(gh, ...step.value); } catch (error) { failure = error; failed = true; }
    step = failed ? steps.throw(failure) : steps.next(body);
  }
}

async function readBounded(steps, { gh, timeoutMs = READ_MS, gate = null }) {
  for (let step = steps.next(); ;) {
    if (step.done) return step.value;
    const [what, args] = step.value;
    let body, failure, failed = false;
    try { body = await restAsync(gh, what, args, { timeoutMs, gate }); } catch (error) { failure = error; failed = true; }
    step = failed ? steps.throw(failure) : steps.next(body);
  }
}

const developmentRefusal = (message) => Object.assign(new Error(`LOCAL_DEVELOPMENT_ONLY: ${message}`), { code: 'LOCAL_DEVELOPMENT_ONLY' });

// Accept only the CLI syntax used by our delivery adapter. Unknown flags,
// alternate hosts, duplicate methods/endpoints and inline flag spellings must
// not let gh interpret a request differently from the policy check.
function requestScope(args) {
  let method, route, fields = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (['--method', '-X', '-f', '-F', '--field', '--raw-field'].includes(arg)) {
      const value = args[++index];
      if (typeof value !== 'string' || !value) throw developmentRefusal('invalid GitHub request argument');
      if (arg === '--method' || arg === '-X') {
        if (method || !/^(GET|HEAD|POST|PATCH|PUT|DELETE)$/i.test(value)) throw developmentRefusal('invalid GitHub request method');
        method = value.toUpperCase();
      } else fields = true;
    } else {
      if (route || typeof arg !== 'string' || !/^repos\/[\w.-]+\/[\w.-]+\/[^\s#]+$/.test(arg)) {
        throw developmentRefusal('only explicit repository REST requests are supported');
      }
      route = arg;
    }
  }
  if (!route) throw developmentRefusal('a GitHub request needs one repository endpoint');
  return { method: method ?? (fields ? 'POST' : 'GET'), route };
}

function* openPullSteps({ repository, branch }) {
  const owner = repository.split('/')[0];
  const list = (yield ['GET pulls', ['--method', 'GET', `repos/${repository}/pulls`,
    '-f', `head=${owner}:${branch}`, '-f', 'state=open']]) ?? [];
  const pr = list[0];
  return pr ? { url: pr.html_url, headRefOid: pr.head?.sha ?? null } : null;
}
export const findOpenPullRequest = (input) => readBlocking(openPullSteps(input), input.gh);
/** findOpenPullRequest without blocking the event loop ({ gh, timeoutMs, gate }, restAsync); the controller tick's reads. */
export const findOpenPullRequestAsync = (input) => readBounded(openPullSteps(input), input);

/** Read-only merge receipt, bound to the exact published PR, reviewed head and base. */
function* integratedSteps({ repository, url, headSha, baseBranch }) {
  const prefix = `https://github.com/${repository}/pull/`;
  if (!url?.startsWith(prefix) || !/^[1-9]\d*$/.test(url.slice(prefix.length))) return null;
  try {
    const receipt = yield ['GET pull', ['--method', 'GET', `repos/${repository}/pulls/${url.slice(prefix.length)}`], { timeoutMs: 30_000 }];
    return receipt?.html_url === url && receipt.merged === true && receipt.head?.sha === headSha &&
      receipt.base?.ref === baseBranch && /^[0-9a-f]{40}$/.test(receipt.merge_commit_sha ?? '') ? receipt.merge_commit_sha : null;
  } catch { return null; }
}
export const integratedPullRequest = (input) => readBlocking(integratedSteps(input), input.gh);
/** integratedPullRequest without blocking the event loop (restAsync); a read that fails or is skipped is null, as there. */
export const integratedPullRequestAsync = (input) => readBounded(integratedSteps(input), input);

/**
 * One pull request as the merge gate reads it (aiworks#138): GET repos/{repo}/pulls/{n}. `mergeable` is GitHub's own
 * answer: true, false, or null while GitHub is still computing it. Throws when the read fails.
 */
function* pullSteps({ repository, number }) {
  const pr = yield ['GET pull', ['--method', 'GET', `repos/${repository}/pulls/${number}`], { timeoutMs: 30_000 }];
  // mergeable_state carries what branch protection says (blocked: required checks or reviews are missing; behind, dirty,
  // draft); it is read, never changed, and a protected branch holds a merge back as a wait instead of a refused call.
  return { url: pr?.html_url ?? null, state: pr?.state ?? null, merged: pr?.merged === true, mergeable: pr?.mergeable ?? null,
    mergeableState: typeof pr?.mergeable_state === 'string' ? pr.mergeable_state : null, draft: pr?.draft === true,
    headRef: pr?.head?.ref ?? null, headSha: pr?.head?.sha ?? null, baseRef: pr?.base?.ref ?? null, mergeCommit: pr?.merge_commit_sha ?? null };
}
export const pullRequest = (input) => readBlocking(pullSteps(input), input.gh);
/** pullRequest without blocking the event loop (restAsync): the merge pass's read of one pull request. */
export const pullRequestAsync = (input) => readBounded(pullSteps(input), input);

const CI_PASSED = new Set(['success', 'neutral', 'skipped']);
const CI_FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'error']);

/**
 * The CI result of one commit (aiworks#42) from its check-runs response and its combined commit status (the statuses
 * non-Actions providers report). `pending`: nothing reported, or a run or status not completed. `failure`: everything
 * completed and one failed, timed out, errored or could not start. `success`: everything completed as success, neutral or
 * skipped. `inconclusive`: completed otherwise (for example cancelled), or more runs or statuses than the page holds.
 * `none` only with `noneExpected` (the repository is declared to run no hosted checks and its base requires none) and both
 * answers complete and empty: a missing, malformed or truncated answer is never read as empty. `checks` are
 * { name, status, conclusion, url }.
 */
export function ciState(body, statusBody, { noneExpected = false } = {}) {
  if (!Array.isArray(body?.check_runs)) throw new Error('GET check-runs returned no check_runs');
  if (!Array.isArray(statusBody?.statuses)) throw new Error('GET status returned no statuses');
  const checks = [
    ...body.check_runs.map((run) => ({ name: String(run.name ?? 'unnamed').slice(0, 200), status: run.status ?? null,
      conclusion: run.conclusion ?? null, url: typeof run.html_url === 'string' ? run.html_url : null })),
    ...statusBody.statuses.map((status) => ({ name: String(status.context ?? 'unnamed').slice(0, 200),
      status: status.state === 'pending' ? 'pending' : 'completed', conclusion: status.state === 'pending' ? null : status.state ?? null,
      url: typeof status.target_url === 'string' ? status.target_url : null })),
  ];
  const truncated = Number(body.total_count) !== body.check_runs.length || Number(statusBody.total_count) !== statusBody.statuses.length;
  if (!checks.length) return { state: noneExpected && !truncated ? 'none' : 'pending', checks };
  if (checks.some((check) => check.status !== 'completed')) return { state: 'pending', checks };
  if (checks.some((check) => CI_FAILED.has(check.conclusion))) return { state: 'failure', checks };
  if (truncated) return { state: 'inconclusive', checks };
  return { state: checks.every((check) => CI_PASSED.has(check.conclusion)) ? 'success' : 'inconclusive', checks };
}

/**
 * Names of the status checks branch protection requires on `branch`:
 * GET repos/{repo}/branches/{branch}/protection/required_status_checks. [] only when GitHub answers 404 saying the branch
 * is not protected or requires no status checks. Any other failure (no access, a bare 404, a rate limit) throws, so it is
 * never read as "none required".
 */
function* requiredSteps({ repository, branch }) {
  let body;
  try {
    body = yield ['GET required status checks', ['--method', 'GET',
      `repos/${repository}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`], { timeoutMs: 30_000 }];
  } catch (error) {
    if (error.status === 404 && /branch not protected|required status checks not enabled/i.test(error.message)) return [];
    throw error;
  }
  if (!Array.isArray(body?.contexts) && !Array.isArray(body?.checks)) throw new Error('GET required status checks returned neither contexts nor checks');
  return [...new Set([...(body.contexts ?? []), ...(body.checks ?? []).map((check) => check?.context)].map(String))];
}
export const requiredStatusChecks = (input) => readBlocking(requiredSteps(input), input.gh);

/**
 * Read-only CI result of a pushed commit: GET repos/{repo}/commits/{sha}/check-runs and GET .../status (REST, one page of
 * 100 each). Only for a repository the owner declared to run no hosted checks (`noHostedChecks`), and only when both are
 * complete and empty, it reads the required status checks of `baseBranch`: with none required the result is `none`; a
 * required check that has not reported keeps the head `pending` under its name.
 */
function* checksSteps({ repository, sha, baseBranch = null, noHostedChecks = false }) {
  const runs = yield ['GET check-runs', ['--method', 'GET', `repos/${repository}/commits/${sha}/check-runs`, '-f', 'per_page=100'], { timeoutMs: 30_000 }];
  const status = yield ['GET status', ['--method', 'GET', `repos/${repository}/commits/${sha}/status`, '-f', 'per_page=100'], { timeoutMs: 30_000 }];
  const none = ciState(runs, status, { noneExpected: true });
  if (!noHostedChecks || !baseBranch || none.state !== 'none') return ciState(runs, status);
  const required = yield* requiredSteps({ repository, branch: baseBranch });
  if (!required.length) return none;
  return { state: 'pending', checks: required.map((name) => ({ name: name.slice(0, 200), status: 'expected', conclusion: null, url: null })) };
}
export const commitChecks = (input) => readBlocking(checksSteps(input), input.gh);
/** commitChecks without blocking the event loop (restAsync): the controller tick's CI reads. */
export const commitChecksAsync = (input) => readBounded(checksSteps(input), input);

/**
 * A campaign declaration is private installation data and is never published (docs/design/WORK_ENVELOPE.md section 5,
 * slice E9): a `declare/...` branch, the former declaration-PR route, is refused before any gh call.
 */
export const declarationBranch = (branch) => /^declare\//i.test(String(branch ?? ''));

// Every PR and comment text passes the shared publication check (aiworks#8) before any GitHub call or body file write.
// `terms` are the installation's private terms; the refusal names categories only.
export function openPullRequest({ gh, repository, baseBranch, branch, title, body, bodyFile, terms = [], local }) {
  if (declarationBranch(branch)) {
    throw Object.assign(new Error(`DECLARATION_PUBLISH_REFUSED: ${branch} is a declaration branch; approved declarations stay private and are never opened as a pull request`), { code: 'DECLARATION_PUBLISH_REFUSED' });
  }
  assertPublishable('pull request', `${branch}
${title}
${body}`, { repository, terms });
  const existing = findOpenPullRequest({ gh, repository, branch });
  if (existing) return existing.url;
  writeFileSync(bodyFile, body, 'utf8');
  let created;
  try {
    created = rest(gh, 'POST pulls', ['--method', 'POST', `repos/${repository}/pulls`,
      '-f', `title=${title}`, '-f', `head=${branch}`, '-f', `base=${baseBranch}`, '-F', `body=@${bodyFile}`], { local });
  } catch (error) {
    // The create may have landed before the failure was reported: reconcile instead of duplicating.
    // A rate-limit refusal is reported as is, so the caller waits for its reset.
    if (error instanceof RateLimitError) throw error;
    const again = findOpenPullRequest({ gh, repository, branch });
    if (again) return again.url;
    throw error;
  }
  if (!created?.html_url) throw new Error('POST pulls returned no html_url');
  return created.html_url;
}

// As the write sends it (publicFields), so a lookup finds the comment whatever its campaign id looks like.
export const marker = (key) => redactPrivateHosts(`<!-- aiworks:${key} -->`);

/** URL of the comment carrying this marker, or null. */
export function findMarkedComment({ gh, repository, issue, key }) {
  const out = exec(gh, ['api', `repos/${repository}/issues/${issue}/comments`, '--paginate',
    '--jq', `.[] | select(.body | contains(${JSON.stringify(marker(key))})) | .html_url`]);
  if (!out.ok) throw new Error(`gh api comments failed: ${out.stderr || out.error}`.slice(0, 500));
  return out.stdout.split('\n').filter(Boolean)[0] ?? null;
}

export function postComment({ gh, repository, issue, body, bodyFile, terms = [] }) {
  assertPublishable('comment', body, { repository, terms });
  writeFileSync(bodyFile, body, 'utf8');
  const created = rest(gh, 'POST comment', ['--method', 'POST', `repos/${repository}/issues/${issue}/comments`, '-F', `body=@${bodyFile}`]);
  if (!created?.html_url) throw new Error('POST comment returned no html_url');
  return created.html_url;
}

/**
 * Close an issue (SELF11: as not planned; close-finished.mjs: as completed), or with `reason` null a pull request, which
 * takes no state reason: one REST PATCH of its state and state reason, never its labels, branch or anything else. Returns
 * the issue GitHub answers with; throws when GitHub does not report it closed.
 */
export function closeIssue({ gh, repository, issue, reason = 'not_planned' }) {
  const closed = rest(gh, 'PATCH issue', ['--method', 'PATCH', `repos/${repository}/issues/${issue}`,
    '-f', 'state=closed', ...(reason ? ['-f', `state_reason=${reason}`] : [])]);
  if (closed?.state !== 'closed') throw new Error('PATCH issue did not report the issue closed');
  return closed;
}

/** One issue's state as GitHub reports it: { state, pullRequest } (a pull request is an issue to this route). Throws when unread. */
export function issueState({ gh, repository, issue }) {
  const found = rest(gh, 'GET issue', ['--method', 'GET', `repos/${repository}/issues/${issue}`], { timeoutMs: 30_000 });
  if (!['open', 'closed'].includes(found?.state)) throw new Error('GET issue returned no state');
  return { state: found.state, pullRequest: Boolean(found.pull_request) };
}
