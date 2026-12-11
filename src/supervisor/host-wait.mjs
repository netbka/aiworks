// aiworks#151: a required test host that does not answer is an external wait, not paid attempts.
//
// A worker whose run needs a check service (config.json `checkServices`, listed for the campaign's repository) and cannot
// reach it ends with evidence-unavailable. Counted as no progress, every retry was another paid run against a host that
// was still down. Here a run's end waits instead, but only when the cause is proven:
//   - the worker's own result is evidence-unavailable and names a network error code (ETIMEDOUT, EHOSTUNREACH, ...)
//     together with the host or name of a check service configured for the campaign's repository (unreachableClaim);
//   - the supervisor's own token-free request to that service's /health, made after the run ended, gets no answer at the
//     network level (probeHost 'unreachable'). Any answer, a certificate it cannot read or any other error is not proof.
// The step then waits with no run (controller `failures.hostWait`) and the same /health is asked again every
// HOST_RECHECK_MS, as the check-service caller does for a service that may come back. Only an `ok` health ends the wait.
// Runs that end this way have their own bound (NO_PROGRESS_LIMIT in the controller), so a host that comes and goes cannot
// buy unbounded paid runs either. The probe never submits a job; a service that declares `auth` gets its credential from
// the controller's own config.json, as the check-service caller sends it, and no message or record ever holds it.
import { isAbsolute, resolve } from 'node:path';
import { checkServiceSettings, remoteGateHttp, serviceCredentialHeadersAsync } from './check-services.mjs';
import { asyncTokenReader } from './token-store.mjs';

/** How often a waiting step's host is asked again, as the check-service caller asks a service that may pass. */
export const HOST_RECHECK_MS = 5 * 60_000;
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
 * The configured service a worker says it could not reach: `{ service, host, code }`, or null. The text must name a
 * network error and the service, by its host name (with or without port) or its configured name, as a whole word.
 */
export function unreachableClaim(text, services) {
  const words = String(text ?? '');
  if (!NETWORK_WORDS.test(words)) return null;
  // The error code the text names, when it names one, before the plain words.
  const code = [...words.matchAll(new RegExp(NETWORK_WORDS.source, 'gi'))].map((match) => match[1]).find(Boolean)?.toUpperCase() ?? 'host unreachable';
  for (const service of services) {
    const url = new URL(service.baseUrl), host = url.hostname.replace(/^\[|\]$/g, '');
    const named = [host, service.name].some((word) => new RegExp(`(?<![\\w.-])${escape(word)}(?![\\w-])`, 'i').test(words));
    if (named) return { service, host: url.host, code };
  }
  return null;
}

const networkCode = (error) => [error?.code, error?.cause?.code, ...(Array.isArray(error?.errors) ? error.errors.map((e) => e?.code) : [])]
  .find((code) => NETWORK_CODES.includes(code)) ?? null;

/**
 * One token-free GET /health of `service`, bounded by its transport: 'up' when it answers `ok`, 'unreachable' when no
 * answer reached this computer (a network error code, or no answer within the bound), 'unknown' for anything else (an
 * answer that is not ok, a refusal, a credential that does not resolve, a certificate this computer cannot read). Never
 * throws. `broker` resolves a declared credential (token-store.mjs asyncTokenReader of the service's own store).
 */
export async function probeHost(service, { client = remoteGateHttp,
  broker = service?.auth ? asyncTokenReader(service.auth.credentialStore ?? { kind: 'windows' }) : null } = {}) {
  try {
    const credential = await serviceCredentialHeadersAsync(service, broker);
    if (credential.problem) return 'unknown';
    const health = await client(service, { headers: credential.headers }).health();
    return health?.status === 'ok' ? 'up' : 'unknown';
  } catch (error) {
    if (networkCode(error) || /^no complete answer in /.test(String(error?.message ?? ''))) return 'unreachable';
    return 'unknown';
  }
}

/** A task's wait on an unreachable host, or null. */
export const hostWaitOf = (task) => {
  const wait = task?.failures?.hostWait;
  return wait && typeof wait === 'object' && typeof wait.service === 'string' ? wait : null;
};
