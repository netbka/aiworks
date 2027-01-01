// The scheduler's admission rules (docs/design/ADAPTIVE_SCHEDULER.md sections 4.1, 4.2, 4.4, 4.5 and 4.6; slices RUN5, RUN7 and RUN8), as
// functions over the store's rows. Behind config.scheduler.enabled (default off) the controller settles each campaign,
// collects its candidates, orders them with orderCandidates and admits at most one per tick: the first candidate whose
// admissionCheck returns null, checked again inside the transaction that records its operation. Nothing here keeps
// authoritative state in memory: open operations, task states, write-domain holders, account waits and the learned
// fan-out are all rows, so a restarted or second controller sees exactly what this one saw.
import { availableParallelism } from 'node:os';
import { campaignLimits } from './campaign.mjs';
import { domainHolders, domainOf } from './work-ownership.mjs';
import { specOf } from './plan.mjs';
import { runNotCounted } from './adapters/executors.mjs';
import { openRunBeats } from './host.mjs';

/**
 * The wait reasons, in the order they are checked. A waiting step always has exactly one: the first that applies.
 * 'launch-turn' is the controller's, after the checks: admissible, but this tick already started one operation.
 */
export const WAIT_REASONS = Object.freeze(['already-running', 'campaign-fanout', 'host-capacity', 'host-pressure', 'write-domain', 'provider-cooldown', 'provider-concurrency', 'launch-turn']);

export const schedulerEnabled = (config) => config?.scheduler?.enabled === true;

/**
 * At most this many worker operations at once across all campaigns on this host: config.scheduler.maxWorkers (1..32),
 * or clamp(floor(cores / 4), 1, 4), because workers run full test suites. This is host safety, not an AW-002 limit: it
 * never stops a campaign, counts runs or money, or notifies the owner. It only says "not now".
 */
export function hostCeiling(config, cores = availableParallelism()) {
  const set = config?.scheduler?.maxWorkers;
  if (Number.isSafeInteger(set) && set >= 1 && set <= 32) return set;
  return Math.min(4, Math.max(1, Math.floor(cores / 4)));
}

/** The campaign's own upper bound on parallel operations: declared slots 1..8, or the host ceiling for "auto". */
export function fanoutBound(declaration, ceiling) {
  const slots = campaignLimits(declaration).slots;
  return slots === 'auto' ? ceiling : slots;
}

/** The campaign's learned fan-out (section 4.4): starts at 1, never above its bound, kept in the `capacity` table. */
export function currentFanout(store, campaignId, bound) {
  const row = store.get("SELECT value FROM capacity WHERE scope = 'campaign' AND id = ?", campaignId);
  return Math.max(1, Math.min(bound, row?.value ?? 1));
}

const FAILED = new Set(['lost', 'timeout', 'exit-without-result', 'invalid-result', 'spawn-failed', 'error']);

/**
 * How a finished run counts for fan-out: 'useful' (an implementer resolved and passed the commit checks, or a verifier
 * accepted, or rejected with a blocking finding: it found a real problem), 'failed' (lost, timed out, no or invalid
 * result, failed launch, error, or evidence-unavailable), or 'neutral' (refunded runs, provider waits, everything else).
 */
export function classifyRun(kind, outcome) {
  if (!outcome || runNotCounted(outcome)) return 'neutral';
  if (FAILED.has(outcome.class)) return 'failed';
  if (outcome.class !== 'result') return 'neutral';
  const value = outcome.value ?? {};
  if (value.result === 'evidence-unavailable' || value.verdict === 'evidence-unavailable') return 'failed';
  if (kind === 'implement') return value.result === 'resolved' ? 'useful' : 'neutral';
  if (value.verdict === 'accepted') return 'useful';
  return value.verdict === 'rejected' && (value.findings ?? []).some((finding) => finding.severity === 'blocking') ? 'useful' : 'neutral';
}

/** Two failed runs of the campaign within one window: thrash, which drops fan-out to 1. */
export function thrashing(store, campaignId, now, windowMs) {
  const recent = store.all("SELECT kind, outcome FROM operations WHERE campaign_id = ? AND state = 'finished' AND updated_at >= ? ORDER BY updated_at DESC LIMIT 8",
    campaignId, now - windowMs);
  return recent.filter((op) => classifyRun(op.kind, op.outcome) === 'failed').length >= 2;
}

/**
 * Adjust the learned fan-out after a run finished (section 4.4): +1 for a useful result while another candidate of the
 * campaign waited only for fan-out; -1 (minimum 1) for a failed run; back to 1 on thrash. Every change is journalled.
 */
export function adjustFanout(store, { campaignId, bound, run, waited = false, thrash = false, now }) {
  const before = currentFanout(store, campaignId, bound);
  let after = before, reason = null;
  if (thrash && before > 1) { after = 1; reason = 'thrash: two failed runs within one backoff window'; }
  else if (run === 'failed' && before > 1) { after = before - 1; reason = 'a run failed'; }
  else if (run === 'useful' && waited && before < bound) { after = before + 1; reason = 'a useful result while work waited for fan-out'; }
  if (after === before) return before;
  store.run(`INSERT INTO capacity (scope, id, value, reason, updated_at) VALUES ('campaign', ?, ?, ?, ?)
    ON CONFLICT (scope, id) DO UPDATE SET value = excluded.value, reason = excluded.reason, updated_at = excluded.updated_at`, campaignId, after, reason, now);
  store.journal(campaignId, after > before ? 'fanout-raised' : 'fanout-lowered', { from: before, to: after, reason }, now);
  return after;
}

/**
 * The host pressure gate (section 4.6, slice RUN7): one sample per admission pass from `sampler` (host.mjs), over the
 * heartbeats of every open run. Returns null or { signal, detail }, which admissionCheck turns into a 'host-pressure'
 * wait for every candidate; open operations are never touched. An episode is one row, capacity ('host', 'pressure'):
 * the pass that starts it journals 'host-pressure' with the signal, the pass that ends it 'host-pressure-cleared'. Each
 * is a conditional write, so a restarted or second controller never journals the same episode twice.
 */
export function hostPressure(store, sampler, now) {
  const pressure = sampler.sample({ now, beats: openRunBeats(store) });
  if (pressure) {
    const started = store.run(`INSERT INTO capacity (scope, id, value, reason, updated_at) VALUES ('host', 'pressure', 1, ?, ?)
      ON CONFLICT (scope, id) DO UPDATE SET value = 1, reason = excluded.reason, updated_at = excluded.updated_at WHERE capacity.value = 0`,
    pressure.signal, now);
    if (started.changes === 1) store.journal(null, 'host-pressure', pressure, now);
  } else {
    const row = store.get("SELECT reason FROM capacity WHERE scope = 'host' AND id = 'pressure' AND value = 1");
    const ended = store.run("UPDATE capacity SET value = 0, updated_at = ? WHERE scope = 'host' AND id = 'pressure' AND value = 1", now);
    if (ended.changes === 1) store.journal(null, 'host-pressure-cleared', { signal: row?.reason ?? null }, now);
  }
  return pressure;
}

/**
 * AW-027 (owner, 2026-12-23): when capacity is short, work that moves a change forward starts before a recheck, and a
 * recheck before an analysis or a live check. The class is read from the task id, the one field every declaration
 * already carries; an id that is not listed here is class 0, so a declaration that names its steps differently is
 * ordered exactly as before. config.json `scheduler.taskPriority: false` switches the classes off.
 */
export const DEFERRED_TASK_RANK = Object.freeze({ RECHECK: 1, ANALYZE: 2, LIVE_CHECK: 2 });
export const taskRank = (taskId) => (Object.hasOwn(DEFERRED_TASK_RANK, taskId) ? DEFERRED_TASK_RANK[taskId] : 0);
/** A deferred step of a campaign registered this long ago has waited long enough to take a reserved start. */
export const STARVATION_BOUND_MS = 4 * 3_600_000;
/** At least one start in this many of a project goes to its deferred steps that waited past the bound. */
export const RESERVED_START_EVERY = 4;
const DEFERRED_RANKS = [...new Set(Object.values(DEFERRED_TASK_RANK))].sort((a, b) => a - b);
// How many of the latest starts are read to find each project's last RESERVED_START_EVERY - 1. Rows are read newest
// first by rowid, which is the order they were recorded in, so the read never scans the table.
const RECENT_STARTS = 200;

/**
 * Fair order (section 4.2): the project whose most recent admitted operation is oldest first (never served first),
 * then the least recently served campaign in it, then campaign age and id; within a campaign verify before implement,
 * then declaration order. "Served" is MAX(operations.created_at), derived from rows: there is no fairness state to lose.
 * A candidate is { campaignId, taskId, kind: 'implement' | 'verify', ord, declaration, createdAt }.
 * config.scheduler.priorityRepositories goes before all of that: steps of a listed repository are offered first, in
 * the order listed, so other projects only get the capacity those steps leave. A running operation is never stopped.
 * The task class (AW-027) is compared inside a project only, after the project order: which project is offered next is
 * decided exactly as before, and within it development and transfers go before rechecks, and rechecks before analyses
 * and live checks. Projects that tie (two that were never served, or served in the same millisecond) are ordered by
 * their oldest waiting campaign and then by their key, so that the class never decides between two projects.
 * No step starves: when none of the project's last RESERVED_START_EVERY - 1 starts was a deferred
 * step, its deferred steps that waited longer than STARVATION_BOUND_MS go first, oldest campaign first. The same holds
 * one class down: when rechecks keep starting and none of those starts was an analysis or live check, the ones that
 * waited that long go first. That is derived from rows too. A plain "old enough counts as urgent" would end the order
 * exactly when it matters, after an outage, when every waiting analysis is old.
 */
export function orderCandidates(store, candidates, config = null, now = Date.now()) {
  const listed = config?.scheduler?.priorityRepositories;
  const priorities = Array.isArray(listed) ? listed : [];
  const rank = (c) => { const at = priorities.indexOf(c.declaration.target.repository); return at < 0 ? priorities.length : at; };
  const served = new Map(store.all('SELECT campaign_id, MAX(created_at) AS at FROM operations GROUP BY campaign_id').map((row) => [row.campaign_id, row.at]));
  const project = (c) => `${c.declaration.target.tenantId}\u0000${c.declaration.target.projectId}`;
  const projectServed = new Map();
  for (const c of candidates) {
    const at = served.get(c.campaignId) ?? -Infinity;
    projectServed.set(project(c), Math.max(projectServed.get(project(c)) ?? -Infinity, at));
  }
  // A project's other campaigns count too, even when they have no candidate now.
  const projectOf = new Map();
  for (const row of store.all('SELECT id, declaration FROM campaigns')) {
    const key = row.declaration?.target ? `${row.declaration.target.tenantId}\u0000${row.declaration.target.projectId}` : null;
    if (key) projectOf.set(row.id, key);
    if (key && projectServed.has(key)) projectServed.set(key, Math.max(projectServed.get(key), served.get(row.id) ?? -Infinity));
  }
  // A project's oldest campaign among the candidates: what orders projects that tie on "served".
  const projectAge = new Map();
  for (const c of candidates) projectAge.set(project(c), Math.min(projectAge.get(project(c)) ?? Infinity, c.createdAt ?? 0));
  const classed = config?.scheduler?.taskPriority !== false;
  const cls = (c) => (classed ? taskRank(c.taskId) : 0);
  const waited = (c) => cls(c) > 0 && now - (c.createdAt ?? now) >= STARVATION_BOUND_MS;
  // Per project, the class from which its next start is reserved for steps that waited past the bound: the first
  // deferred class that has such a step and that none of the project's latest starts reached.
  const reservedFrom = new Map();
  const aged = candidates.filter(waited);
  if (aged.length) {
    const projects = new Set(aged.map(project));
    const latest = new Map();
    for (const op of store.all('SELECT campaign_id, task_id FROM operations ORDER BY rowid DESC LIMIT ?', RECENT_STARTS)) {
      const key = projectOf.get(op.campaign_id);
      if (!projects.has(key)) continue;
      const starts = latest.get(key) ?? [];
      if (starts.length < RESERVED_START_EVERY - 1) latest.set(key, [...starts, taskRank(op.task_id)]);
    }
    for (const key of projects) {
      const starts = latest.get(key) ?? [];
      const from = DEFERRED_RANKS.find((value) => aged.some((c) => project(c) === key && cls(c) >= value) && !starts.some((start) => start >= value));
      if (from !== undefined) reservedFrom.set(key, from);
    }
  }
  const turn = (c) => (waited(c) && cls(c) >= (reservedFrom.get(project(c)) ?? Infinity) ? 0 : 1);
  return [...candidates].sort((a, b) =>
    (rank(a) - rank(b)) ||
    // Two projects that were never served give NaN here (-Infinity minus itself), which reads as a tie like any other.
    (projectServed.get(project(a)) - projectServed.get(project(b))) ||
    (projectAge.get(project(a)) - projectAge.get(project(b))) || project(a).localeCompare(project(b)) ||
    (turn(a) - turn(b)) || (turn(a) ? cls(a) - cls(b) : (a.createdAt ?? 0) - (b.createdAt ?? 0)) ||
    ((served.get(a.campaignId) ?? -Infinity) - (served.get(b.campaignId) ?? -Infinity)) ||
    ((a.createdAt ?? 0) - (b.createdAt ?? 0)) || a.campaignId.localeCompare(b.campaignId) ||
    ((a.kind === 'verify' ? 0 : 1) - (b.kind === 'verify' ? 0 : 1)) || (a.ord - b.ord));
}

function lightReport(store, candidate) {
  const { declaration, taskId, kind } = candidate;
  const task = specOf(store, candidate.campaignId, taskId, declaration);
  const executor = declaration.executor;
  const chain = executor.kind === 'cli-chain' ? executor.providers : [executor];
  // A fallback must be just as restricted as the first choice. No planning, brokered code or browser.
  return (kind === 'implement' || kind === 'verify') && task?.deliverable === 'report' && !task.web &&
    chain.length > 0 && chain.every((p) => ['claude-cli', 'codex-cli'].includes(p.kind) && p.researchOnly === true);
}

/**
 * The one reason this candidate waits, or null when it may start now (section 4.1). Checked in WAIT_REASONS order, from
 * rows only, so the controller can call it again inside the recording transaction. `providerWaiting(candidate)` tells
 * whether every authorized provider for it is waiting (the controller's executorChoice); `pressure` is this pass's
 * hostPressure sample (null: none), which can only refuse; `integrated(campaignId, taskRow, declaration)` releases a published domain once it is in its base,
 * and `gateOnly(declaration)` releases a cancelled campaign's published domain in a target only the merge gate integrates (domainHolders).
 * `accountFull(candidate)` returns null, or the account of the provider the candidate would get when that account
 * throttled earlier and is at its learned limit (accounts.mjs accountFull, slice RUN8).
 */
export function admissionCheck(store, candidate, { ceiling, pressure = null, researchDuringGates = false, providerWaiting = () => false, accountFull = () => null, integrated = () => false, gateOnly = () => false, heldPulls }) {
  const open = store.all("SELECT campaign_id, task_id FROM operations WHERE state IN ('recorded', 'dispatched')");
  if (open.some((op) => op.campaign_id === candidate.campaignId && op.task_id === candidate.taskId)) return { reason: 'already-running' };
  const bound = fanoutBound(candidate.declaration, ceiling);
  const fanout = currentFanout(store, candidate.campaignId, bound);
  if (open.filter((op) => op.campaign_id === candidate.campaignId).length >= fanout) return { reason: 'campaign-fanout', detail: { fanout } };
  if (open.length >= ceiling) return { reason: 'host-capacity', detail: { ceiling } };
  if (pressure && !(researchDuringGates === true && pressure.signal === 'gates' && lightReport(store, candidate))) {
    return { reason: 'host-pressure', detail: pressure };
  }
  if (candidate.kind === 'implement') {
    const spec = candidate.declaration.tasks.find((task) => task.id === candidate.taskId);
    const holders = domainHolders(store, { campaignId: candidate.campaignId, taskId: candidate.taskId, domain: domainOf(candidate.declaration, spec) }, { integrated, gateOnly, heldPulls });
    if (holders.length) return { reason: 'write-domain', detail: { holders } };
  }
  if (providerWaiting(candidate)) return { reason: 'provider-cooldown' };
  const full = accountFull(candidate);
  if (full) return { reason: 'provider-concurrency', detail: full };
  return null;
}
