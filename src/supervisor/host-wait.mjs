// aiworks#151: a required test host that does not answer is an external wait, not paid attempts.
//
// A worker whose run needs a check service (config.json `checkServices`, listed for the campaign's repository) and cannot
// reach it ends with evidence-unavailable. Counted as no progress, every retry was another paid run against a host that
// was still down. Here a run's end waits instead, but only when the cause is proven:
//   - the worker's own result is evidence-unavailable and names a network error code (ETIMEDOUT, EHOSTUNREACH, ...)
//     together with the host or name of a check service configured for the campaign's repository (unreachableClaims);
//   - the supervisor's own token-free request to that service's /health, made after the run ended, gets no answer at the
//     network level (probeHost 'unreachable'). Any answer, a certificate it cannot read or any other error is not proof.
//     Every service the text names is asked, so one that answers never hides another that does not.
// The step then waits with no run (controller `failures.hostWait`) and the same /health is asked again every
// HOST_RECHECK_MS, as the check-service caller does for a service that may come back. Only an `ok` health releases it. A
// wait lasts at most HOST_WAIT_LIMIT_MS: then the host is asked once more and, still not ok, the step ends as not done
// with a follow-up (AW-017), so it never holds its campaign or its files for ever. When nobody asked just before that
// moment (the supervisor was down), it takes two not-ok answers HOST_RECHECK_MS apart (#159). Runs that end this way have
// their own bound (NO_PROGRESS_LIMIT in the controller), so a host that comes and goes buys neither unbounded paid runs
// nor an unbounded row of waits. The probe never submits a job; a service that declares `auth` gets its credential from
// the controller's own config.json, as the check-service caller sends it, and no message or record ever holds it.
import { isAbsolute, resolve } from 'node:path';
import { checkServiceSettings, remoteGateHttp, serviceCredentialHeadersAsync } from './check-services.mjs';
import { asyncTokenReader } from './token-store.mjs';

/** How often a waiting step's host is asked again, as the check-service caller asks a service that may pass. */
export const HOST_RECHECK_MS = 5 * 60_000;
/** The longest one wait lasts, by the clock from its start: the check-service caller's offer window (OFFER_WINDOW_MS). */
export const HOST_WAIT_LIMIT_MS = 24 * 3600_000;
/** A request without an answer after this long counts as 'unknown': above the bounds of the credential store and /health. */
export const PROBE_LIMIT_MS = 90_000;
// Network errors that mean no answer reached this computer: what a worker writes and what Node's client throws.
const NETWORK_CODES = ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'];
const NETWORK_WORDS = new RegExp(`\\b(${NETWORK_CODES.join('|')})\\b|\\b(?:destination )?host (?:is )?unreachable\\b`, 'i');
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The check services of `config` that list `repository`, with a relative caFile read from `base` (the data folder). */
export function requiredHosts(config, repository, base = process.cwd()) {
  const repo = String(repository ?? '').toLowerCase();
  if (!repo) return [];
  return checkServiceSettings(config).services.filter((service) => Object.hasOwn(service.projects, repo))
    .map((service) => (isAbsolute(service.caFile) ? service : { ...service, caFile: resolve(base, service.caFile) }));
}

/** Every text a worker's evidence-unavailable result can explain itself in: implementer or verifier. */
export function resultText(value) {
  if (!value || typeof value !== 'object') return '';
  return [value.summary, value.tried, value.verdictSummary, ...(Array.isArray(value.evidence) ? value.evidence : []),
    ...(Array.isArray(value.findings) ? value.findings.flatMap((f) => [f?.description, f?.evidence]) : []),
    ...(Array.isArray(value.checks) ? value.checks.map((c) => c?.detail) : [])].filter((part) => typeof part === 'string').join('\n');
}

/**
 * The configured services a worker's text names beside a network error: `[{ service, host, code }]`, empty without one.
 * A service is named by its host name (with or without port) or its configured name, as a whole word. Which of them is
 * down is for the supervisor's own request to prove, never for the text.
 */
export function unreachableClaims(text, services) {
  const words = String(text ?? '');
  if (!NETWORK_WORDS.test(words)) return [];
  // The error code the text names, when it names one, before the plain words.
  const code = [...words.matchAll(new RegExp(NETWORK_WORDS.source, 'gi'))].map((match) => match[1]).find(Boolean)?.toUpperCase() ?? 'host unreachable';
  return services.flatMap((service) => {
    const url = new URL(service.baseUrl), host = url.hostname.replace(/^\[|\]$/g, '');
    const named = [host, service.name].some((word) => new RegExp(`(?<![\\w.-])${escape(word)}(?![\\w-])`, 'i').test(words));
    return named ? [{ service, host: url.host, code }] : [];
  });
}

const networkCode = (error) => [error?.code, error?.cause?.code, ...(Array.isArray(error?.errors) ? error.errors.map((e) => e?.code) : [])]
  .find((code) => NETWORK_CODES.includes(code)) ?? null;

/**
 * One token-free GET /health of `service`: 'up' when it answers `ok`; 'unreachable' when no answer reached this computer
 * (a network error code, or no answer within the transport's bound); 'refused' for HTTP 401 or 403; 'not-ok' for any other
 * answer; 'unknown' when it cannot tell (a credential that does not resolve, an unreadable certificate). Never throws.
 * `broker` resolves a declared credential (token-store.mjs asyncTokenReader of the service's own store).
 */
export async function probeHost(service, { client = remoteGateHttp,
  broker = service?.auth ? asyncTokenReader(service.auth.credentialStore ?? { kind: 'windows' }) : null } = {}) {
  try {
    const credential = await serviceCredentialHeadersAsync(service, broker);
    if (credential.problem) return 'unknown';
    const health = await client(service, { headers: credential.headers }).health();
    return health?.status === 'ok' ? 'up' : 'not-ok';
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) return 'refused';
    if (Number.isInteger(error?.status)) return 'not-ok';
    if (networkCode(error) || /^no complete answer in /.test(String(error?.message ?? ''))) return 'unreachable';
    return 'unknown';
  }
}

const ANSWERS = Object.freeze({ unreachable: 'does not answer', refused: 'answers but refuses the request (its credential)',
  'not-ok': 'answers, but not that it is ok', unknown: 'could not be asked (its credential, its certificate or no answer in time)' });
/** What a waiting step's host last did, in words that are true for that answer and name no address. */
export const answerWords = (answer) => ANSWERS[answer] ?? ANSWERS.unknown;
/** Every answer probeHost can give; anything else is 'unknown'. */
export const hostAnswerOf = (answer) => (answer === 'up' || Object.hasOwn(ANSWERS, answer) ? answer : 'unknown');

/** A task's wait on an unreachable host, or null. */
export const hostWaitOf = (task) => {
  const wait = task?.failures?.hostWait;
  return wait && typeof wait === 'object' && typeof wait.service === 'string' ? wait : null;
};

/** From when on a not-ok answer ends the wait: its limit, or one recheck after the one late answer (`lateAnswerAt`). */
export const hostWaitEnds = (wait) => Math.max(wait.since + HOST_WAIT_LIMIT_MS, (wait.lateAnswerAt ?? 0) + HOST_RECHECK_MS);

/**
 * The last_error of a step released from its wait. Kept, not cleared, so that the next worker is told of the earlier run
 * and keeps its committed work, as after any retry (controller baseNote). The count makes each such prompt its own: an
 * identical one would be refused as a predictable repeat (failure-review.mjs sameFailedInput). Names no address.
 */
export const releasedWords = (task, why) =>
  `host-unreachable: run ${task.failures?.['host-unreachable'] ?? 1} could not reach check service ${hostWaitOf(task)?.service}; ${why}`;
