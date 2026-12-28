import { addOperation, emptyUsage, hasReportedUsage, mergeUsage, planningUsage } from '../supervisor/token-usage.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative, isAbsolute } from 'node:path';
import { Store } from '../supervisor/store.mjs';
import { heldBaseReads } from '../supervisor/adapters/git.mjs';
import { campaignStatus, campaignPause, campaignCancel, campaignRecheck, campaignStart, supervisorLiveness } from '../supervisor/api.mjs';
import { DEFAULTS } from '../supervisor/controller.mjs';
import { safeText } from './roadmap.mjs';
import { pendingInstructions } from '../supervisor/instructions.mjs';
import { answerChange, answersOf, changeGuidance, changeKey, decisionId, isDecision, MAX_PARTS, recordedDecision, structuredDecision } from '../supervisor/decisions.mjs';
import { followUp } from '../supervisor/work-list.mjs';
import { criterionEvidence, MAX_FEEDBACK, OWNER_CHANGES, passedCheck, reviewRecords, unresolvedOf, verifiedReview } from '../supervisor/result-review.mjs';
import { acceptanceMode, effectiveLimits, projectLimitsOf } from '../supervisor/project-settings.mjs';
import { mergeSettings } from '../supervisor/merge.mjs';
import { previewManifest, previewSupport, PreviewError, PreviewSessions } from '../supervisor/preview.mjs';
import { captureSupport, CaptureError } from '../supervisor/preview-capture.mjs';
import { serverPreviewDeclaration, serverPreviewPlan, serverPreviewSupport } from '../supervisor/preview-server.mjs';
import { packageCacheOf } from '../supervisor/preview-packages.mjs';
import { resolveCheckout, resolveLocalProject } from '../supervisor/project-connect.mjs';
import { configuredGitCommand } from './merges.mjs';
import { agyCodeRoles, roleUnavailableReason, runNotCounted } from '../supervisor/adapters/executors.mjs';
import { registryEntriesFor, releaseRecordPath, repairRoundsSource } from '../supervisor/campaign.mjs';
import { configuredGovernanceRoot } from '../supervisor/governance.mjs';
import { parseReference } from '../supervisor/reading.mjs';
import { coordinatorView, LANE as COORDINATOR_LANE, postOwnerMessage } from '../supervisor/coordinator.mjs';
import { CODE_ROOT, revisionNotMerged, runtimeTrust } from '../supervisor/provenance.mjs';
import { COMMANDS, stateCopy, stopReasonWords } from './copy.mjs';
import { configuredRepositories, connectedProjects, projectConnectionEnabled } from './projects.mjs';
import { openOnProfile, setRoleModelPreference, shallowHomesRoot, configuredAccounts } from '../supervisor/accounts.mjs';
export { shallowHomesRoot };
import { removeShallowProfile } from '../supervisor/adapters/caam.mjs';
import { FORWARD_STEPS, RELEASE_STOP, releaseMode } from '../supervisor/release/state.mjs';
import { checkReleaseNow, healthCheckBlocker, releaseStopped } from '../supervisor/release/health.mjs';
import { isLocalTarget } from '../supervisor/local-candidates.mjs';
import { pauseSummary, projectOf, sameProject } from './views.mjs';
import { ownerPauseReason, ownerReply, WITHHELD_REPLY } from './owner-text.mjs';

const readConfig = (dataDir) => {
  try { return JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')); } catch { return {}; }
};

/** Why an instruction the credential filter flags is refused, and what to change. Nothing is recorded or sent for it. */
export const INSTRUCTION_LOOKS_SENSITIVE = 'This text looks like it may contain a credential, so nothing was sent. Remove any key, token, password or session value and send again.';
// `detail` is the machine's own reason, for the page's Details disclosure; `message` is what the owner reads.
const fail = (status, message, detail = null) => Object.assign(new Error(message), { status, ...(detail ? { detail } : {}) });
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// A project as a pause scope names it: a GitHub repository or the lp- id of a project without GitHub, never a path.
const PROJECT = /^(?:[\w.-]+\/[\w.-]+|lp-[a-z0-9][a-z0-9-]{0,38})$/;
const githubLink = (value) => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+(?:#issuecomment-\d+)?$/.test(value ?? '') ? value : null;
/**
 * The step's own result on GitHub, or null: a pull request in its campaign's repository for a commit, and for a report
 * the comment posted on the step's own issue there (controller.mjs publishes it nowhere else). A link to another
 * repository, issue or pull request is not this step's evidence, so it is never offered as its result.
 */
function ownResultLink(value, repository, spec) {
  const link = githubLink(value);
  const at = link && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)(#issuecomment-\d+)?$/.exec(link);
  if (!at || at[1].toLowerCase() !== String(repository ?? '').toLowerCase()) return null;
  if (spec?.deliverable === 'report') return at[2] === 'issues' && at[4] && Number(at[3]) === spec.issue ? link : null;
  return at[2] === 'pull' && !at[4] ? link : null;
}
const code = (value) => /^[a-z][a-z0-9-]{0,60}$/i.test(value ?? '') ? value : null;
function publicTaskWait(task, spec) {
  if (task.blocked) return ({ B3: 'Owner decision or environment authorization required', stalled: 'Bounded attempts exhausted; recovery required' })[task.blocked.class] ?? 'Required evidence or worker recovery is blocked';
  const error = String(task.last_error ?? '');
  if (error.startsWith('dependency-integration:')) return `Waiting for verified dependencies in main: ${spec.dependsOn.join(', ')}`;
  if (error.startsWith('waiting for executor availability:')) return 'Waiting for an eligible provider; automatic retry scheduled';
  if (error.startsWith('quota:')) return 'Provider usage limit; automatic retry scheduled';
  if (task.retry_at) return `Retry after ${code(error.split(':')[0]) ?? 'worker failure'}`;
  return null;
}

/**
 * Why a step waits and what AIWorks does next by itself: the supervisor's own `wait` of the step in status (RUN9,
 * ADAPTIVE_SCHEDULER section 6), never a sentence of the dashboard's (plan §6.12 C7, UI11). Status builds it from
 * supervisor fields only, so no worker text reaches it. Only its code, its two sentences and its time are served, with
 * the owner's word for an AI worker (OWNER_WORKSPACE §2.1). A step being worked on, ready to start, stopped, finished or
 * in finished work has no wait: who is on it, the stop copy or the result says where it stands.
 */
// Settled campaigns' views, kept by store path and campaign id (supervisorSnapshot).
const SETTLED = new Set(['finished', 'cancelled']);
const settledViews = new Map();
const settledMarks = (store) => ({
  journal: new Map(store.all('SELECT campaign_id, MAX(seq) AS seq FROM journal GROUP BY campaign_id').map((row) => [row.campaign_id, row.seq])),
  events: new Map(store.all('SELECT campaign_id, MAX(seq) AS seq FROM events GROUP BY campaign_id').map((row) => [row.campaign_id, row.seq])),
  // Task and operation rows change without a journal entry, so their versions and times are part of the mark too.
  tasks: new Map(store.all('SELECT campaign_id, SUM(version) AS v, MAX(updated_at) AS at FROM tasks GROUP BY campaign_id').map((row) => [row.campaign_id, `${row.v}:${row.at}`])),
  operations: new Map(store.all('SELECT campaign_id, COUNT(*) AS n, MAX(updated_at) AS at FROM operations GROUP BY campaign_id').map((row) => [row.campaign_id, `${row.n}:${row.at}`])) });
// A pause reason is checked for credentials whole, never cut short (aiworks#75).
const pauseText = (reason) => { const text = String(reason ?? ''); return safeText(text, text.length); };
const ownerWords = (text) => safeText(String(text ?? ''), 300).replace(/\bAI provider\b/g, 'AI worker').replace(/\bprovider account\b/g, 'AI worker account');
function stepWait(task, wait, control) {
  if (!wait || ['running', 'ready'].includes(wait.code) || task.blocked || ['finished', 'cancelled'].includes(control)) return null;
  return { code: code(wait.code), text: ownerWords(wait.text), next: ownerWords(wait.next), until: wait.until ?? null };
}

/** A stopped step in the §7.7 words of the state copy module, with its one primary action (open the step issue). */
function stepStopped(task, label, issueUrl) {
  if (!task.blocked) return null;
  const reason = String(task.blocked.reason ?? '');
  // An owner decision: the worker said so, it made no progress, or the checker still rejects it after the repair rounds.
  const key = task.blocked.class === 'B3' || /^verifier still rejects/.test(reason) ? 'needs-decision' : /^admission blocked/.test(reason) ? 'recorded-blocker' : 'failed-attempts';
  const { title, text, primary } = stateCopy(key, { step: label, reason: stopReason(task), attempts: task.attempts, url: issueUrl });
  return { key, kind: stopKind(task.blocked), title, text, primary };
}

/**
 * Which stop this is, from the supervisor's own reason prefixes (controller.mjs), so the step offers only what the
 * existing authority supports for it: the repair limit, a change inside a protected area or another boundary, no
 * progress, another owner decision, failed attempts or an admission refusal. Never worker text.
 */
function stopKind(blocked) {
  const reason = String(blocked?.reason ?? '');
  if (/^verifier still rejects/.test(reason)) return 'repair-limit';
  if (/^boundary violation on [\w.-]+: changes inside the project's protected areas/.test(reason)) return 'protected-area';
  if (/^boundary violation/.test(reason)) return 'boundary';
  if (/^no progress/.test(reason)) return 'no-progress';
  if (blocked?.class === 'B3') return 'owner-decision';
  if (/^admission blocked/.test(reason)) return 'admission';
  return 'failed-attempts';
}

// A step's risk label (OWNER_UI_V2 section 4), from recorded evidence only: the router's risk indicator on the step's
// routed runs (R0 low, R1 medium, R2 high) and a high risk declared on the step or its goal; a declared value only
// raises it. With neither, the risk is not known: null, never "low".
const RISK_LEVELS = { R0: 'low', R1: 'medium', R2: 'high' };
const RISK_ORDER = ['low', 'medium', 'high'];
function stepRisks(operations, declaration) {
  const routed = new Map();
  for (const op of operations.filter((item) => ['implement', 'verify'].includes(item.kind))) {
    const level = RISK_LEVELS[op.routing?.decision?.indicators?.risk];
    if (level && RISK_ORDER.indexOf(level) > RISK_ORDER.indexOf(routed.get(op.task_id) ?? null)) routed.set(op.task_id, level);
  }
  return (task) => {
    const declared = declaration.routing?.risk === 'high' || task?.routing?.risk === 'high';
    if (declared) return { level: 'high', source: 'declared' };
    const level = routed.get(task?.id);
    return level ? { level, source: 'routing' } : null;
  };
}

// The limits of a goal in force, numbers only (project-settings.mjs effectiveLimits: the declaration's, with repair rounds
// from the project's settings or the default when it names none); null where none is set.
const LIMIT_KEYS = ['slots', 'maxWorkerRuns', 'maxRepairRounds', 'maxRetriesPerTask'];
const limitsOf = (limits) => (limits && typeof limits === 'object' && !Array.isArray(limits)
  ? Object.fromEntries(LIMIT_KEYS.map((key) => [key, Number.isFinite(limits[key]) ? limits[key] : null])) : null);

/**
 * The approved versions of one goal and the plan amendments admitted into it, from existing evidence only: the journal's
 * registration and authorization amendments (with the limits each recorded, and whether its AI workers or model routing
 * changed) and the plan_amendments rows (slice E3; none until child admission is on). The immutable scope cannot change
 * in an amendment (api.mjs SCOPE_CONFLICT), so a difference is only in limits, AI workers or routing. Limits a version
 * did not record stay unknown (null), so a difference is said only between two recorded versions.
 */
function goalVersions(store, c) {
  const int = (value) => (Number.isSafeInteger(value) ? value : null);
  const versions = [];
  for (const row of store.all("SELECT at, kind, detail FROM journal WHERE campaign_id = ? AND kind IN ('registered', 'authorization-amended', 'executor-amended', 'routing-amended') ORDER BY seq", c.id)) {
    if (row.kind === 'registered') versions.push({ version: int(row.detail?.authorizationVersion), at: row.at, kind: 'registered', limits: null, changed: [], from: null });
    else if (row.kind === 'authorization-amended') {
      const limits = limitsOf(row.detail?.limits), before = versions.at(-1)?.limits ?? null;
      versions.push({ version: int(row.detail?.to), at: row.at, kind: 'amended', from: int(row.detail?.from), limits, changed: [],
        limitChanges: limits && before ? LIMIT_KEYS.filter((key) => limits[key] !== before[key]).map((key) => ({ key, from: before[key], to: limits[key] })) : null });
    } else if (versions.length) versions.at(-1).changed.push(row.kind === 'executor-amended' ? 'workers' : 'routing');
  }
  // The newest version's limits are the declaration's own.
  if (versions.length && versions.at(-1).version === c.authorization_version) versions.at(-1).limits ??= limitsOf(effectiveLimits(store, c.declaration));
  let amendments = [];
  try {
    amendments = store.all('SELECT seq, authorization_version, ops, created_at FROM plan_amendments WHERE campaign_id = ? ORDER BY seq', c.id).map((row) => {
      const ops = Array.isArray(row.ops) ? row.ops : [];
      const steps = (op) => ops.filter((item) => item?.op === op).map((item) => item.task?.id).filter((taskId) => identifier.test(taskId ?? ''));
      return { seq: row.seq, at: row.created_at, authorizationVersion: int(row.authorization_version), added: steps('add'), revised: steps('revise'), cancelled: steps('cancel') };
    });
  } catch { amendments = []; }
  return { versions: versions.slice(-20), amendments: amendments.slice(-20) };
}

/** What the owner can do with a piece of work: Resume first when paused; Pause, Check again and Cancel in the More menu. */
function workControls(control) {
  if (control === 'paused') return { primary: 'resume', more: ['recheck', 'cancel'] };
  if (control === 'registered') return { primary: null, more: ['pause', 'recheck', 'cancel'] };
  // Finished, cancelled or cancelling work accepts no command (applyCommand refuses it), so it has no menu.
  return { primary: null, more: [] };
}

/** One journal entry with supervisor-authored fields only: the activity journal and a step's own history share it. */
const publicEvent = (item, op) => ({
  id: item.seq, campaignId: item.campaign_id, at: item.at, kind: code(item.kind),
  operation: typeof item.detail?.op === 'string' && /^[\w.-]{1,220}$/.test(item.detail.op) ? item.detail.op : null,
  action: code(item.detail?.action), outcome: code(item.detail?.class), terminal: code(item.detail?.terminal),
  blocking: Number.isSafeInteger(item.detail?.blocking) ? item.detail.blocking : null, run: Number.isSafeInteger(item.detail?.run) ? item.detail.run : null,
  taskId: identifier.test(op?.task_id ?? item.detail?.task ?? '') ? op?.task_id ?? item.detail.task : null,
  executor: code(item.detail?.executor ?? op?.executor_kind), fromExecutor: code(item.detail?.from),
  reason: code(item.detail?.reason), credits: item.detail?.credits === true || /credits\/billing/.test(item.detail?.detail ?? ''),
});

const HISTORY_LIMIT = 30;
/**
 * Every step's own history (OWNER_WORKSPACE §4.8, slice S5): its attempts with how each ended, from `operations`, and
 * its journal events. A read-only query of one campaign's records; an entry belongs to a step only when the supervisor
 * recorded it for that step, so one step never shows another's. Worker text never leaves: codes, counts, times, run IDs.
 */
function stepHistories(store, campaignId, rows) {
  const histories = new Map(), of = (taskId) => {
    if (!histories.has(taskId)) histories.set(taskId, { attempts: [], events: [] });
    return histories.get(taskId);
  };
  const operations = new Map();
  for (const op of rows) {
    operations.set(op.id, op);
    const { attempts } = of(op.task_id);
    if (attempts.length >= HISTORY_LIMIT) continue;
    const terminal = op.outcome?.class === 'result' ? op.outcome.value?.result ?? op.outcome.value?.verdict ?? null : null;
    attempts.push({ id: /^[\w.-]{1,220}$/.test(op.id) ? op.id : null, role: op.kind === 'verify' ? 'Verifier' : 'Implementer', executor: code(op.executor_kind),
      state: code(op.state), startedAt: op.created_at, endedAt: ['finished', 'abandoned'].includes(op.state) ? op.updated_at : null,
      outcome: code(op.outcome?.class), terminal: code(terminal), refunded: op.outcome?.refunded === true,
      blockingFindings: op.outcome?.class === 'result' && Array.isArray(op.outcome.value?.findings) ? op.outcome.value.findings.filter((f) => f?.severity === 'blocking').length : null });
  }
  for (const item of store.all("SELECT seq, campaign_id, at, kind, detail FROM journal WHERE campaign_id = ? AND kind NOT IN ('event-dashboard-command', 'lease-acquired') ORDER BY seq DESC LIMIT 2000", campaignId)) {
    const event = publicEvent(item, typeof item.detail?.op === 'string' ? operations.get(item.detail.op) ?? null : null);
    if (!event.taskId) continue;
    const { events } = of(event.taskId);
    if (events.length < HISTORY_LIMIT) events.push(event);
  }
  return histories;
}

/**
 * Why the merge gate holds a published result (src/supervisor/merge.mjs `wait` and its refusals), as one code the owner
 * view words itself: the gate's own sentences name commits and branches, so only the code leaves this module. Routine
 * codes are waits the gate or a repair round settles by itself; the others need someone to look (owner.mjs mergeWaits).
 */
const MERGE_WAIT_CODES = [
  [/^your checkout has unsaved changes$/, 'local-unsaved'],
  [/^main has \d+ commits AIWorks did not put there$/, 'local-unrecorded'],
  [/^local main is not trusted/, 'local-untrusted'],
  [/^the checkout that has main checked out cannot be read$/, 'local-unreadable'],
  [/^the local branch .*not the verified/, 'local-version-mismatch'],
  [/^the local merge gate merges into main only/, 'local-destination-mismatch'],
  [/is not the review item recorded for this task$/, 'local-review-mismatch'],
  [/^waits for your acceptance of this checked version/, 'acceptance'],
  [/^held by the owner/, 'held'],
  [/^CI failed/, 'checks-failed'],
  [/^CI has not passed/, 'checks-pending'],
  [/not computed mergeability/, 'mergeability-pending'],
  [/not mergeable/, 'conflict'],
  [/could not be read/, 'unreadable'],
  [/does not exist/, 'pr-missing'],
  [/is not open/, 'pr-closed'],
  [/^merged on GitHub|in the base but GitHub does not report/, 'merged-differently'],
  [/head .* is not the|base .* is not the declared/, 'branch-mismatch'],
  // AW-026: the repository's required test host has not passed the tree to be merged yet (merge.mjs, merge-refresh.mjs).
  [/test host /, 'test-host'],
  [/refresh|gate|base/i, 'base-moved'],
];
export function mergeWaitCode(kind, text, local = false) {
  if (kind === 'merge-refused') return local ? 'local-refused' : 'refused';
  return MERGE_WAIT_CODES.find(([pattern]) => pattern.test(String(text ?? '')))?.[1] ?? 'other';
}

/**
 * The newest merge wait or refusal the gate journaled for each step's verified head, by task: { kind, at }. A wait of an
 * earlier head is not this result's, so it is not returned; a step the gate never held has none.
 */
function mergeWaits(store, campaignId, taskRows) {
  const verified = new Map(taskRows.map((task) => [task.task_id, task.verified_sha]));
  const waits = new Map();
  for (const item of store.all("SELECT at, kind, detail FROM journal WHERE campaign_id = ? AND kind IN ('merge-waiting', 'merge-refused') ORDER BY seq DESC LIMIT 500", campaignId)) {
    const taskId = item.detail?.task;
    if (!taskId || waits.has(taskId) || !verified.get(taskId) || item.detail?.sha !== verified.get(taskId)) continue;
    waits.set(taskId, { kind: mergeWaitCode(item.kind, item.detail?.reason, item.detail?.local === true), at: item.at });
  }
  return waits;
}

function runStats(operations) {
  const tasks = new Map();
  for (const op of operations) {
    if (!['finished', 'recorded', 'dispatched'].includes(op.state)) continue;
    const step = tasks.get(op.task_id) ?? { runs: 0, runningRuns: 0, retries: 0 };
    tasks.set(op.task_id, step);
    if (op.state !== 'finished') step.runningRuns++;
    else if (!op.outcome?.refunded && !runNotCounted(op.outcome)) {
      step.runs++;
      if (op.outcome?.class !== 'result') step.retries++;
    }
  }
  return tasks;
}

function usageToday(operations, now) {
  const start = new Date(now).setHours(0, 0, 0, 0);
  const summary = emptyUsage();
  for (const op of operations) {
    if (op.state === 'finished' && op.updated_at >= start &&
        (hasReportedUsage(op) || !(op.outcome?.refunded || runNotCounted(op.outcome)))) addOperation(summary, op);
  }
  return summary;
}

export function projectUsage(campaigns, by = 'repository') {
  const projects = new Map();
  for (const campaign of campaigns) {
    if (!campaign[by]) continue;
    const key = campaign[by].toLowerCase();
    const project = projects.get(key) ?? { [by]: campaign[by], usage: emptyUsage() };
    mergeUsage(project.usage, campaign.usage);
    projects.set(key, project);
  }
  return [...projects.values()];
}

const TIERS = ['economy', 'standard', 'strongest'];
const modelName = (value) => /^[a-z0-9][a-z0-9._:-]{0,79}$/i.test(value ?? '') ? value : null;
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
/** One run's model: the provider, the model its receipt names (null when not recorded) and its tier name. */
const modelUsed = (view) => view ? { executor: code(view.executor), model: modelName(view.model), effort: modelName(view.effort), tier: TIERS.includes(view.tierName) ? view.tierName : null } : null;
// The status reason is built from fixed labels only (MOD6). This keeps it to that shape, so no other text can reach the page.
const MOVED_UP = /^Moved to the (?:economy|standard|strongest|tier \d+) model after (?:poor-quality results|(?:\w+ (?:rejected|unusable|timed-out|without evidence) (?:attempt|review)s?)(?: and \w+ (?:rejected|unusable|timed-out|without evidence) (?:attempt|review)s?)*)$/;
/** Why a step moved to a stronger model, in the status's own words; a sentence of any other shape becomes the general one. */
function movedUp(escalation) {
  if (!escalation) return null;
  const tier = TIERS.includes(escalation.toTierName) ? escalation.toTierName : null;
  return { stage: escalation.stage === 'verify' ? 'verify' : 'implement', tier,
    reason: MOVED_UP.test(escalation.reason ?? '') ? escalation.reason : `Moved to ${tier ? `the ${tier}` : 'a stronger'} model after poor-quality results` };
}
export function stepRouting(row) {
  return { implement: modelUsed(row?.routing?.implement), verify: modelUsed(row?.routing?.verify), movedUp: movedUp(row?.routing?.escalation) };
}

// ---- Scoped reading (SCOPED_READING section 8, slice UI18, the dashboard half of READ3). The status `reading` is the
// source; the rule a returned change broke and the sections the next attempt was given come from the supervisor's own
// records of that check and that attempt. Only a path, a section slug and a heading leave this module: never document
// text, a finding or any other worker text. A step whose status `reading` is null gets null, so it shows nothing new. ----

const FALLBACK_REASONS = ['missing', 'ambiguous', 'not-markdown', 'unreadable'];
const CITE_KINDS = ['covered', 'section-miss', 'unreferenced-doc'];
const READING_LIST_LIMIT = 8;
/** `{ path, anchor }` of a repository reference, or null when it is not one or would carry anything else. */
function sectionOf(path, anchor) {
  const parsed = parseReference(anchor ? `${path}#${anchor}` : path);
  return parsed && safeText(parsed.path, 512) === parsed.path ? parsed : null;
}
/** A heading as the document names it, one line and bounded; null when it is missing or looks like a secret. */
function headingOf(value) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
  return text && safeText(text, 120) === text ? text : null;
}
/** The newest dispatch's sections added from this work's other steps (journal `reading-guide-extended`), distinct. */
function extendedSections(rows, taskId) {
  const out = [];
  for (const { detail } of rows) {
    const section = detail?.task === taskId ? sectionOf(detail.path, detail.anchor) : null;
    if (!section?.anchor || out.some((item) => item.path === section.path && item.anchor === section.anchor)) continue;
    out.push(section);
    if (out.length >= READING_LIST_LIMIT) break;
  }
  return out;
}
/**
 * The records a campaign's step readings use, each read once: the latest finished check of a step and the journal's
 * `reading-guide-extended` entries. `operations`, when given, are the campaign's operations newest first (created_at,
 * then seq), so the latest check comes from them instead of one query per step.
 */
function readingRecords(store, campaignId, operations = null) {
  let extended = null;
  return {
    check: (taskId) => (operations ? operations.find((op) => op.task_id === taskId && op.kind === 'verify' && op.state === 'finished') ?? null
      : store.get("SELECT created_at, outcome FROM operations WHERE campaign_id = ? AND task_id = ? AND kind = 'verify' AND state = 'finished' ORDER BY created_at DESC, seq DESC LIMIT 1",
        campaignId, taskId)),
    extended: () => (extended ??= store.all("SELECT detail FROM journal WHERE campaign_id = ? AND kind = 'reading-guide-extended' ORDER BY seq DESC LIMIT 200", campaignId)),
  };
}
/**
 * A step's reading, from its status `reading`: the counts and fallbacks as status has them; `broke`, the sections the
 * blocking findings of the step's latest check cite when that check returned the change; `next`, whether an attempt
 * started after that check, and which of those sections it was given. Null when status has none.
 */
export function stepReading(store, campaignId, taskId, reading, records = readingRecords(store, campaignId)) {
  if (!reading) return null;
  const fallbacks = (reading.fallbacks ?? []).flatMap((item) => {
    const section = sectionOf(item?.path, item?.anchor);
    return section?.anchor ? [{ ...section, reason: FALLBACK_REASONS.includes(item.reason) ? item.reason : null }] : [];
  }).slice(0, READING_LIST_LIMIT);
  const check = records.check(taskId);
  const value = check?.outcome?.class === 'result' ? check.outcome.value : null;
  const blocking = new Set((Array.isArray(value?.findings) ? value.findings : []).filter((f) => f?.severity === 'blocking').map((f) => f.id));
  const broke = [];
  for (const cite of value?.verdict === 'rejected' && Array.isArray(check.outcome.reading?.cites) ? check.outcome.reading.cites : []) {
    const section = blocking.has(cite?.finding) ? sectionOf(cite.path, cite.anchor) : null;
    if (!section || broke.some((item) => item.path === section.path && item.anchor === section.anchor)) continue;
    broke.push({ ...section, heading: section.anchor ? headingOf(cite.heading) : null, kind: CITE_KINDS.includes(cite.classification) ? cite.classification : null });
    if (broke.length >= READING_LIST_LIMIT) break;
  }
  // The first attempt after that check is the one the repair round started; its references hold the sections it was given.
  const after = broke.length ? store.get("SELECT packet FROM operations WHERE campaign_id = ? AND task_id = ? AND kind = 'implement' AND created_at > ? ORDER BY created_at, seq LIMIT 1",
    campaignId, taskId, check.created_at) : null;
  const given = new Set((Array.isArray(after?.packet?.references) ? after.packet.references : []).map((item) => item?.path));
  return { anchored: count(reading.anchored), fallbacks, misses: { section: count(reading.misses?.section), unreferenced: count(reading.misses?.unreferenced) },
    extended: count(reading.extended), extendedSections: count(reading.extended) ? extendedSections(records.extended(), taskId) : [],
    broke: broke.map((item) => ({ ...item, given: after ? given.has(item.anchor ? `${item.path}#${item.anchor}` : item.path) : null })),
    nextStarted: broke.length ? Boolean(after) : null };
}

// The command names config.json may set (`commands.<name>`). Only the names leave this module, never the configured value:
// a command is an executable path and its arguments (OWNER_WORKSPACE §8, slice S8).
const COMMAND_NAMES = ['claude', 'codex', 'cursor', 'agy', 'chrome', 'git', 'gh'];
/** The AI workers this computer can have, in the order the owner reads them. AGY is listed only when set up or allowed. */
const WORKERS = [
  { kind: 'claude-cli', command: 'claude', fallback: true }, { kind: 'codex-cli', command: 'codex' },
  { kind: 'cursor-cli', command: 'cursor' }, { kind: 'agy-cli', command: 'agy', needs: ['chrome'], optional: true },
];
const TERMINAL = ['finished', 'cancelled'];

/** Which `commands.<name>` entries this computer's config.json sets, by name only. */
export function configuredCommandNames(config) {
  const commands = config?.commands;
  if (!commands || typeof commands !== 'object' || Array.isArray(commands)) return [];
  return COMMAND_NAMES.filter((name) => Array.isArray(commands[name]) && commands[name].length > 0 && commands[name].every((part) => typeof part === 'string' && part.length > 0));
}

/**
 * The AI workers of this computer, once each (OWNER_WORKSPACE §4.3, slice S8). Each campaign's own provider rows are
 * merged: a worker is "running" when any active campaign runs it, "waiting" for a usage limit with the earliest time
 * AIWorks tries again, "unavailable" with the supervisor's reason, "not-set-up" when config.json sets no command for it
 * (Claude falls back to `claude` on PATH, as the controller does), and "host-unavailable" when it cannot run on this
 * operating system at all. Finished and cancelled work no longer waits for anything, so its rows are not read.
 * Whatever the merged state, `blocked` counts the active goals that cannot use it now (`blockedReason` is the
 * supervisor's first reason) and `limited` those waiting for its usage limit, so a worker running in one goal is not
 * shown as free while another goal waits for it.
 */
export function aiWorkers(campaigns, config, { platform = process.platform, now = Date.now() } = {}) {
  const names = configuredCommandNames(config), active = campaigns.filter((c) => !TERMINAL.includes(c.control));
  return WORKERS.filter((w) => !w.optional || names.includes(w.command) || active.some((c) => c.executors.includes(w.kind))).map((w) => {
    const rows = active.flatMap((c) => (c.providers ?? []).filter((p) => p.kind === w.kind && p.priority !== null));
    const setUp = names.includes(w.command) && (w.needs ?? []).every((name) => names.includes(name)) ? 'configured' : w.fallback ? 'default' : 'missing';
    const hostLimit = w.kind === 'cursor-cli' && platform === 'win32' ? 'windows' : null;
    const limit = roleUnavailableReason({ kind: w.kind }, 'implementer', 'commit', platform, false, { agyCodeRoles: agyCodeRoles(config) });
    const waits = rows.filter((p) => ['cooldown', 'retry-due'].includes(p.state) && p.retryAt !== null);
    const unavailable = rows.find((p) => p.state === 'unavailable');
    const state = hostLimit ? 'host-unavailable' : rows.some((p) => p.state === 'running') ? 'running' : setUp === 'missing' ? 'not-set-up'
      : unavailable ? 'unavailable' : waits.length ? 'waiting' : 'ready';
    const retryAt = state === 'waiting' ? Math.min(...waits.map((p) => p.retryAt)) : null;
    return { kind: w.kind, state, setUp, usedBy: rows.length, retryAt, overdue: retryAt !== null && retryAt <= now,
      reason: state === 'waiting' ? waits.find((p) => p.retryAt === retryAt).reason ?? 'quota' : state === 'unavailable' ? unavailable.reason : null,
      credits: state === 'waiting' && waits.some((p) => p.credits), availabilityReason: state === 'unavailable' ? unavailable.availabilityReason : null,
      hostLimit, buildLimit: !limit ? null : w.kind === 'agy-cli' ? 'web-only' : 'checks-only',
      blocked: rows.filter((p) => p.state === 'unavailable').length,
      blockedReason: rows.find((p) => p.state === 'unavailable' && p.availabilityReason)?.availabilityReason ?? null, limited: waits.length };
  });
}

/**
 * Release mode per project (OWNER_WORKSPACE §10.3 and S13, AUTO_RELEASE.md section 9 and R9; slices S8 and UI15): Review
 * only is on; Auto Release is off, unavailable, and `missing` says exactly why, one condition of AUTO_RELEASE.md
 * section 3 each. There is no switch and no field a page could turn into one: a switch needs a valid release grant, and
 * the dashboard reads none, so none can exist until #33 (REL11). `waitsFor` links that decision when config.json
 * "autoReleaseDecision" names it (a GitHub issue link); otherwise it is null and the mode shows no link, so a
 * disposable review copy names no real issue. `enabled` is config.json `release.enabled === true`; `stop` is
 * releaseStopState's `set`.
 * `connected` are the connected project records when Add project is on, so Release mode lists every project Settings
 * lists: a connected GitHub project by its repository, and a project without GitHub with the sentence that release does
 * not apply to it yet, since no work can start there (aiworks#11 review 5 G10).
 */
export function releaseModes(repositories, { waitsFor = null, connected = [], enabled = false, stop = false, selfRepository, releaseSetups = new Map() } = {}) {
  const projects = new Map();
  const github = connected.filter((record) => record.source_kind === 'github').map((record) => record.github_repository);
  for (const repository of [...repositories, ...github]) if (/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') && !projects.has(repository.toLowerCase())) projects.set(repository.toLowerCase(), repository);
  const local = connected.filter((record) => record.source_kind !== 'github').sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((record) => ({ repository: null, project: record.id, name: record.name, mode: null, modes: [], text: RELEASE_LOCAL }));
  const switches = [enabled === true ? null : RELEASE_MISSING.off,
    stop === true ? RELEASE_MISSING.stopped : stop === false ? null : RELEASE_MISSING.stopUnknown].filter(Boolean);
  return [...[...projects.values()].sort((a, b) => a.localeCompare(b)).map((repository) => {
    if (selfRepository?.toLowerCase() === repository.toLowerCase()) return { repository, mode: 'maintenance', modes: [],
      text: 'The running AIWorks installation is updated through its maintenance procedure.' };
    const setup = releaseSetups.get(repository.toLowerCase());
    const observed = setup?.authorized ? setup : null;
    const problem = setup?.code ? setup : null;
    const missing = [...(problem ? [problem] : observed?.authorized ? [] : [RELEASE_MISSING.grant]), ...switches];
    if (enabled && observed) {
      const on = observed.authorized && observed.mode === 'auto-release' && !problem && stop === false;
      return { repository, mode: on ? 'auto-release' : 'review-only', modes: [
        { key: 'review-only', label: 'Review only', on: !on, text: 'Merging follows the project merge permissions.' },
        { key: 'auto-release', label: 'Auto Release', on, available: on, missing: on ? [] : missing,
          text: on ? 'The release supervisor checks the standing grant and exact verified merge before each deployment.'
            : 'Automatic release is waiting for current destination authority or a release stop to clear.', waitsFor: null }] };
    }
    return { repository, mode: 'review-only', modes: [
    { key: 'review-only', label: 'Review only', on: true, text: 'Release is not enabled here. Merging follows the project’s merge permissions.' },
    { key: 'auto-release', label: 'Auto Release', on: false, available: false,
      text: problem ? 'The supervisor recorded a problem with this project’s release setup.'
        : 'Automatic release needs a validated project grant or runnable publishing instructions.',
      missing, waitsFor }] };
  }), ...local];
}
// Why Auto Release is unavailable, one condition each (AUTO_RELEASE.md section 3). The grant comes first: without it
// nothing else matters, and the dashboard reads no grant, so it is always missing here.
const RELEASE_MISSING = {
  grant: { code: 'no-grant', text: 'No valid release grant is recorded for this project.' },
  off: { code: 'switched-off', text: 'Auto Release is switched off on this computer.' },
  stopped: { code: 'release-stop', text: 'Stop all releases is on.' },
  stopUnknown: { code: 'release-stop-unknown', text: 'Whether Stop all releases is on cannot be read.' },
};
const RELEASE_LOCAL = 'Release does not apply to a project without GitHub. Independently checked results can be applied to your folder automatically; Review shows what happened.';

// Journal details can include native command output. Expose only known release outcomes and discard older reasons.
function recordedReleaseSetups(store, dataDir, now) {
  const latest = store.all(`SELECT lower(json_extract(c.declaration, '$.target.repository')) AS repository,
    j.kind, j.detail, MAX(j.seq) AS seq
    FROM journal j JOIN campaigns c ON c.id = j.campaign_id
    WHERE j.kind IN ('publish-skipped','publish-finished','release-grant-checked')
    GROUP BY repository`);
  const setups = new Map();
  for (const { repository, kind, detail } of latest) {
    const reason = detail?.reason;
    if (kind === 'release-grant-checked') {
      if (detail.problem) {
        const message = {
          'owner-managed-release': 'The project registry assigns this release to the owner.',
          'grant-file-missing': 'The file named by the project’s release authorization is missing on its base branch.',
          'invalid-grant-format': 'The registered source contains no machine-readable release grant.',
          'grant-unavailable': 'The supervisor could not validate the current project release grant.',
        }[detail.problem];
        setups.set(repository, message ? { code: detail.problem, text: message } : RELEASE_MISSING.grant);
        continue;
      }
      const { project, source, approval, digest, version, grantedAt, expiresAt, destinations } = detail;
      const seen = store.get('SELECT * FROM release_grants WHERE project = ?', project);
      let pointer, recordPath;
      try {
        const root = configuredGovernanceRoot(dataDir);
        const entries = registryEntriesFor(repository, root);
        if (entries.length === 1 && entries[0].id === project) {
          pointer = entries[0].governance?.releaseAuthorization;
          recordPath = releaseRecordPath(pointer, root);
        }
      } catch { /* The current registry is unavailable. */ }
      if (!pointer || !Array.isArray(destinations) || !seen || seen.revoked || seen.digest !== digest || seen.version !== version ||
          seen.source !== source || seen.approval !== approval || recordPath !== source || pointer.source !== (detail.authoritySource ?? source) || pointer.approval !== approval ||
          !(Date.parse(grantedAt) <= now && now < Date.parse(expiresAt))) {
        setups.set(repository, RELEASE_MISSING.grant);
        continue;
      }
      const record = { version, grantedAt, destinations: destinations.map((id) => ({ id })) };
      const on = destinations.some((destination) => releaseMode(store, { project, destination, grant: { record } }) === 'auto-release');
      if (on) setups.set(repository, { authorized: true, mode: 'auto-release' });
      else setups.set(repository, { code: 'no-enabled-destination', text: 'This grant has no enabled deployment destination.' });
    } else if (kind === 'publish-skipped') {
      if (reason === 'The project documents no publishing steps') setups.set(repository, { code: 'no-publishing-steps', text: 'The checked revision has no project publishing instructions in a supported location.' });
      else if (reason === 'The publishing steps name no command AIWorks can run' || reason === 'The publishing steps use a tool AIWorks does not run by itself') setups.set(repository, { code: 'unsupported-publishing-steps', text: 'The project’s publishing instructions contain no supported release procedure.' });
    }
  }
  return setups;
}

/** Settings (slice S8): configured command names, the AI workers once for this computer, accounts, and release mode per project. */
export function computerSettings(campaigns, config, { platform = process.platform, now = Date.now(), local = [], repositories = [], connected = [], accounts = [],
  releaseStop = { set: false, since: null }, releaseSetups = new Map() } = {}) {
  // The AI workers count work in projects without GitHub too (`local`, localRuns); release mode is for repositories only.
  return { commands: configuredCommandNames(config), workers: aiWorkers([...campaigns, ...local], config, { platform, now }),
    accounts,
    modelPreferences: savedModelOrder(config),
    releases: releaseModes([...repositories, ...campaigns.map((c) => c.repository)], { waitsFor: issueLink(config?.autoReleaseDecision), connected,
      enabled: config?.release?.enabled === true, stop: releaseStop.set, selfRepository: config?.selfHosting?.repository, releaseSetups }),
    // Stop all releases (AUTO_RELEASE.md 4.5): whether RELEASE-STOP is set; `set` null when it cannot be read.
    releaseStop,
    // Where supervisor faults are tracked: config.json "supervisorIssue" (a GitHub issue link) when set, so a disposable
    // review copy can name a made-up one; otherwise null, and the owner view links AIWorks' own (owner.mjs SUPERVISOR_ISSUE).
    supervisorIssue: issueLink(config?.supervisorIssue) };
}

const ACCOUNT_PROVIDERS = ['claude', 'codex', 'agy', 'cursor'];
const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// The folder a provider's login is saved in inside a profile (src/supervisor/accounts.mjs configuredAccounts).
const LOGIN_FOLDER = { claude: '.claude', codex: '.codex', agy: '.agy', cursor: '.cursor' };
// An account's wait by the outcome class its reason starts with (src/supervisor/accounts.mjs ACCOUNT_SCOPED).
const WAIT_STATE = { quota: 'usage-limit', auth: 'sign-in', unavailable: 'unavailable' };
const PREFERENCE_ROLES = ['implementer', 'verification'];
// The saved model order of each role the page shows; any other value reads as nothing saved. Work does not read it:
// each piece of work uses the order its approved plan names (SUPERVISOR.md section 13).
const savedModelOrder = (config) => Object.fromEntries(PREFERENCE_ROLES.map((role) =>
  [role, Array.isArray(config?.modelPreferences?.[role]) ? config.modelPreferences[role] : []]));
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;

function refusal(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * The worker accounts as the page shows them: whose login, whether it is saved on this computer, and one state. The wait
 * reason itself is never served: it can carry a worker's raw error text (OWNER_WORKSPACE §10.1). Neither is any path.
 */
export function dashboardAccounts(store, config, { now = Date.now(), dataDir } = {}) {
  const root = shallowHomesRoot(config, dataDir);
  return configuredAccounts(store, config, { now, dataDir }).map(({ id, provider, kind, name, usage }) => {
    const open = usage.open ?? 0;
    const waitClass = typeof usage.waitReason === 'string' ? usage.waitReason.split(':')[0] : null;
    const outcomes = usage.outcomes ?? {};
    return { id, provider, kind, name: safeText(name, 64),
      hasLogin: ACCOUNT_PROVIDERS.includes(provider) && ACCOUNT_NAME.test(name) && existsSync(join(root, name, LOGIN_FOLDER[provider])),
      state: usage.coolingDown ? WAIT_STATE[waitClass] ?? 'unavailable' : open > 0 ? 'in-use' : 'ready',
      retryAt: usage.coolingDown && Number.isFinite(usage.retryAt) ? new Date(usage.retryAt).toISOString() : null,
      open, limit: usage.limit ?? null,
      runs: { finished: (usage.totalOperations ?? 0) - (outcomes.open ?? 0), withResult: outcomes.result ?? 0, usageLimit: outcomes.quota ?? 0 },
      runMinutes: Math.round((usage.totalDurationMs ?? 0) / 60_000) };
  });
}

/**
 * Remove an account's saved login folder from this computer: only a login saved here, and never while it runs work. Its
 * run history, usage-limit wait and learned limit stay. They are AIWorks' records, not the login, and ending a wait here
 * would send work straight back to an account at its limit. The dashboard never writes the supervisor store.
 */
export function removeDashboardAccount(dataDir, { provider, name } = {}) {
  if (!ACCOUNT_PROVIDERS.includes(provider) || typeof name !== 'string' || !ACCOUNT_NAME.test(name)) {
    throw refusal(400, 'Provider must be claude, codex, agy or cursor, and the account name only letters, numbers, dots, dashes and underscores.');
  }
  const root = shallowHomesRoot(readConfig(dataDir), dataDir);
  if (!existsSync(join(root, name, LOGIN_FOLDER[provider]))) throw refusal(404, 'This account has no saved login on this computer.');
  const account = `${provider}/${name}`;
  const path = join(dataDir, 'supervisor.db');
  if (existsSync(path)) {
    const store = new Store(path, { readOnly: true });
    try {
      if (openOnProfile(store, account) > 0) throw refusal(409, 'This account is running work right now. Remove its login after that work finishes.');
    } finally { store.close(); }
  }
  const { removed } = removeShallowProfile({ kind: `${provider}-cli`, name, root });
  return { success: true, account, removed };
}

export function configuredModelPreferences(dataDir) {
  return savedModelOrder(readConfig(dataDir));
}

/**
 * Save one role's model order in the shape the supervisor reads (src/supervisor/accounts.mjs applyModelPreferences): a
 * list of model names, each tied to one AI worker when `kind` is given. Only Builder and Independent checker have an
 * order, because nothing reads one for another role. The other role's order is kept. An empty list returns the role to
 * AIWorks' own order.
 */
export function saveDashboardModelPreferences(dataDir, { role, models, kind = null } = {}) {
  if (!PREFERENCE_ROLES.includes(role)) throw refusal(400, 'Choose Builder or Independent checker.');
  if (!Array.isArray(models) || models.length > 10 || !models.every((model) => typeof model === 'string' && MODEL_NAME.test(model))) {
    throw refusal(400, 'List up to 10 model names, each in letters, numbers, dots, colons, slashes or dashes.');
  }
  if (kind !== null && !WORKERS.some((worker) => worker.kind === kind)) throw refusal(400, 'Choose an AI worker from the list.');
  return setRoleModelPreference(dataDir, role, models.map((model) => kind ? { model, kind } : model));
}

/** `value` when it is a GitHub issue link, else null. */
function issueLink(value) {
  return typeof value === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(value) ? value : null;
}

// The controller's own next action for a finished campaign is one of two fixed sentences naming the repository; it
// is passed through only when it is exactly one of them (other next actions can quote stored worker text).
const FINISHED_ACTION = /^(?:Planning reports published in [\w.-]+\/[\w.-]+; review recommendations before assigning implementation|Release gate: review campaign deliveries under [\w.-]+\/[\w.-]+'s own merge and release policy)\.$/;
function publicNextAction(c, status, tasks, operations) {
  if (c.control === 'finished' && status.release.expected?.length) return status.release.complete
    ? 'Verified work is deployed and passed the project health check.' : 'The release supervisor is continuing or reconciling deployment; see Releases for its recorded outcome.';
  if (c.control === 'finished') return FINISHED_ACTION.test(c.next_action ?? '') ? c.next_action : 'All registered deliverables published; repository acceptance and release remain separate gates';
  if (c.control === 'cancelled') return 'Campaign cancelled';
  if (c.control === 'paused') return 'Paused; existing workers may finish';
  if (c.control === 'cancel-requested') return 'Cancellation requested; waiting for owned workers to stop';
  if (!status.controller.live) return 'Waiting for a live campaign controller';
  if (status.blocker) return `Blocked: ${status.blocker.kind === 'budget' ? 'worker-run limit reached' : code(status.blocker.kind) ?? 'required recovery'}`;
  if (operations.length) return `${operations[0].kind === 'verify' ? 'Verify' : 'Implement'} ${operations[0].task_id}`;
  const next = tasks.find((task) => task.state !== 'done' && !task.blocked && c.declaration.tasks.find((s) => s.id === task.task_id).dependsOn.every((id) => tasks.find((t) => t.task_id === id)?.state === 'done'));
  if (next) return publicTaskWait(next, c.declaration.tasks.find((s) => s.id === next.task_id)) ?? `Next task: ${next.task_id}`;
  return tasks.some((task) => task.blocked) ? 'Required task gates remain blocked; independent eligible work continues' : 'Waiting for dependency deliveries';
}

function heartbeat(dataDir, runDir) {
  try {
    const path = realpathSync(join(runDir, 'heartbeat'));
    const inside = relative(realpathSync(join(dataDir, 'runs')), path);
    if (inside.startsWith('..') || isAbsolute(inside) || statSync(path).size > 40) return null;
    const time = Number(readFileSync(path, 'utf8'));
    return Number.isSafeInteger(time) && time > 0 && time <= Date.now() + 5000 ? time : null;
  } catch { return null; }
}

function outputAt(dataDir, runDir) {
  try {
    const path = realpathSync(join(runDir, 'stdout.json'));
    const inside = relative(realpathSync(join(dataDir, 'runs')), path);
    if (inside.startsWith('..') || isAbsolute(inside)) return null;
    const stat = statSync(path);
    return stat.isFile() && stat.size > 0 && stat.mtimeMs <= Date.now() + 5000 ? stat.mtimeMs : null;
  } catch { return null; }
}

// Claude Code writes a headless session's transcript under <config>/projects/<cwd slug>/<session>.jsonl.
const claudeTranscript = (workspace, sessionId) => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects',
  String(workspace).replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
const PROGRESS_MAX_BYTES = 64 * 1024 * 1024;
const toolName = (value) => /^[A-Za-z][\w.-]{0,60}$/.test(value ?? '') ? value : null;

/**
 * Evidence that a running worker is doing work, not merely alive: counts of turns and tool calls and the
 * time of the last one, read from the provider's own streamed record. Only counts, tool names and
 * timestamps leave this function; prompts, commands, file contents and model text never do.
 */
function workerProgress(dataDir, op) {
  try {
    const kind = op.executor_kind ?? 'claude-cli';
    const path = kind === 'claude-cli' ? claudeTranscript(op.workspace, op.session_id) : realpathSync(join(op.run_dir, 'stdout.json'));
    if (kind !== 'claude-cli' && relative(realpathSync(join(dataDir, 'runs')), path).startsWith('..')) return null;
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0 || stat.size > PROGRESS_MAX_BYTES) return null;
    let turns = 0, toolCalls = 0, lastTool = null, lastAt = null;
    // The newest tool call that has no result yet: the worker is waiting on it (a test suite, a build), not idle.
    let open = null;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (kind === 'claude-cli') {
        if (event.type === 'user') {
          const done = (Array.isArray(event.message?.content) ? event.message.content : []).filter((part) => part?.type === 'tool_result').map((part) => part.tool_use_id);
          if (open && done.includes(open.id)) open = null;
          continue;
        }
        if (event.type !== 'assistant') continue;
        turns++;
        const at = Date.parse(event.timestamp ?? '');
        if (Number.isFinite(at)) lastAt = at;
        for (const part of event.message?.content ?? []) {
          if (part?.type !== 'tool_use') continue;
          toolCalls++; lastTool = toolName(part.name);
          open = { id: part.id, tool: lastTool, since: Number.isFinite(at) ? at : null };
        }
      } else {
        const item = event.item;
        if (event.type === 'item.started' && item?.type === 'command_execution') open = { id: item.id, tool: 'command', since: stat.mtimeMs };
        if (event.type === 'item.completed' && open && item?.id === open.id) open = null;
        if (event.type === 'item.completed' && item?.type === 'agent_message') turns++;
        if (event.type === 'item.completed' && ['command_execution', 'mcp_tool_call'].includes(item?.type)) {
          toolCalls++; lastTool = item.type === 'mcp_tool_call' ? toolName(`${item.server}.${item.tool}`) : 'command';
        }
        lastAt = stat.mtimeMs;
      }
    }
    return { source: kind === 'claude-cli' ? 'session-transcript' : 'streamed-output', turns, toolCalls, lastTool,
      lastActivityAt: lastAt ?? stat.mtimeMs, updatedAt: stat.mtimeMs,
      runningTool: open?.tool ?? null, runningSince: open ? open.since ?? lastAt ?? stat.mtimeMs : null };
  } catch { return null; }
}

/** A task's stop reason in the owner's words (the copy module); never the stored free text, which may quote a worker. */
const stopReason = (task) => stopReasonWords(task.blocked, task.repair_rounds);

/**
 * What happened since a point in time, for the owner's "since you last looked" summary: published steps,
 * failed or rejected worker runs and the supervisor's own step errors and liveness problems (kept apart by kind),
 * from the journal's supervisor-authored fields only.
 */
function recentEvents(store, since, now) {
  if (!Number.isSafeInteger(since) || since > now) return null;
  const published = [], failures = [];
  for (const item of store.all(`SELECT campaign_id, at, kind, detail FROM journal WHERE at >= ? AND kind IN ('published', 'operation-finished', 'step-error', 'liveness-defect')
      ORDER BY seq DESC LIMIT 2000`, since)) {
    const task = identifier.test(item.detail?.task ?? '') ? item.detail.task : null;
    if (item.kind === 'published') published.push({ campaignId: item.campaign_id, taskId: task, url: githubLink(item.detail?.url), at: item.at });
    // Provider limits and unavailable providers are waits, not failures; a rejection by the independent checker is.
    else if (item.kind !== 'operation-finished' || !['result', 'unavailable', 'quota'].includes(item.detail?.class) || item.detail?.terminal === 'rejected') {
      failures.push({ campaignId: item.campaign_id, at: item.at, kind: item.kind === 'operation-finished' ? item.detail?.terminal === 'rejected' ? 'rejected' : 'failed-run' : item.kind });
    }
  }
  return { since, published, failures };
}

/**
 * Every goal's control (OWNER_UI_V2 WP1: pause for all, a project or a goal), projects without GitHub included: the
 * versions a pause or resume binds, and for a paused goal who paused it (`pauseScope`: all, project or goal), when, and
 * how many runs it started are still open, so the page says "stopping" until the last one ends and "stopped" after.
 */
export function goalControls(store) {
  return store.all("SELECT id FROM campaigns WHERE control IN ('registered', 'paused') ORDER BY created_at").map(({ id }) => {
    const c = store.campaign(id), paused = c.control === 'paused'
      ? store.get("SELECT at, detail FROM journal WHERE campaign_id = ? AND kind = 'paused' ORDER BY seq DESC LIMIT 1", id) : null;
    const scope = paused?.detail?.scope;
    return { id, project: projectOf(c.declaration), control: c.control, version: c.version, authorizationVersion: c.authorization_version,
      scopeDigest: c.scope_digest, openRuns: store.openOperations(id).length, pausedAt: paused?.at ?? null,
      pauseScope: !paused ? null : scope?.kind === 'all' ? { kind: 'all' } : scope?.kind === 'project' && PROJECT.test(scope.project ?? '') ? { kind: 'project', project: scope.project } : { kind: 'goal' } };
  });
}

// The states of a release (release/state.mjs, AUTO_RELEASE.md 7.1). Anything else reads as unknown, never as done.
const RELEASE_STATES = new Set(['eligible', 'locked', 'merging', 'merged', 'deploying', 'deployed', 'applying', 'applied', 'checking', 'accepted',
  'rolling-back', 'rolled-back', 'rollback-failed', 'unknown', 'refused']);
const RELEASE_OUTCOMES = new Set(['done', 'failed', 'not-done', 'refused']);
const RELEASE_HISTORY_STEPS = [...FORWARD_STEPS, 'rollback'];

/**
 * The releases recorded in the store (slice REL3), the latest attempt per step, for the five-step ladder on Results and
 * the unknown and failure lines in Needs you (AUTO_RELEASE.md section 9, slice UI15). Built switched off (#33): nothing
 * writes them yet, so this is empty today. Only names, states, step names and outcomes leave here, each checked: an
 * unrecognised state or outcome is `unknown`, and an outcome not recorded is null (started, not finished).
 */
function recordedReleases(store, { config = null, stop = null, now = Date.now() } = {}) {
  if (!store.get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'releases'")) return [];
  const latest = new Map();
  for (const r of store.all('SELECT * FROM releases ORDER BY created_at, attempt')) latest.set(`${r.campaign_id}/${r.task_id}`, r);
  return [...latest.values()].map((r) => ({ id: safeText(r.id, 200), project: identifier.test(r.project) ? r.project : null,
    destination: identifier.test(r.destination) ? r.destination : null, campaignId: r.campaign_id, taskId: r.task_id,
    verifiedSha: /^[0-9a-f]{40}$/.test(r.verified_sha ?? '') ? r.verified_sha : null,
    state: RELEASE_STATES.has(r.state) ? r.state : 'unknown', step: RELEASE_HISTORY_STEPS.includes(r.step) ? r.step : null,
    steps: Array.isArray(r.steps) ? r.steps.filter((step) => FORWARD_STEPS.includes(step)) : [],
    history: (Array.isArray(r.history) ? r.history : []).filter((entry) => RELEASE_HISTORY_STEPS.includes(entry?.step))
      .map((entry) => ({ step: entry.step, outcome: entry.outcome === null || entry.outcome === undefined ? null : RELEASE_OUTCOMES.has(entry.outcome) ? entry.outcome : 'unknown',
        endedAt: Number.isSafeInteger(entry.endedAt) ? entry.endedAt : null })),
    stepStartedAt: Number.isSafeInteger(r.step_started_at) ? r.step_started_at : null, updatedAt: r.updated_at,
    // Whether it still holds its destination's lock: a failed rollback the owner resolved (release-resolve) no longer does.
    holdsLock: Boolean(store.get('SELECT 1 AS held FROM release_locks WHERE release_id = ?', r.id)),
    // Releases (OWNER_UI_V2 WP9): what the release row itself recorded, checked field by field. A row recorded before
    // eligibility kept the destination has destinationDetails null, and the owner view says the restore scope is unknown.
    grantVersion: Number.isSafeInteger(r.grant_version) ? r.grant_version : null,
    destinationDetails: releaseDestination(r.eligibility?.inputs?.destination),
    change: releaseChange(r.eligibility?.inputs?.classification),
    mergeCommit: /^[0-9a-f]{40}$/.test(r.merge_commit ?? '') ? r.merge_commit : null,
    deployedDigest: RELEASE_DIGEST.test(r.deployed_digest ?? '') ? r.deployed_digest : null,
    previousDigest: RELEASE_DIGEST.test(r.previous_digest ?? '') ? r.previous_digest : null,
    healthCheck: releaseHealth(r.health_check),
    // Check the site now: offered only when release/health.mjs would let it run; otherwise the exact reason.
    checkNow: (({ reason }) => ({ available: reason === null, reason }))({ reason: healthCheckBlocker({ release: r, config, stop, now }) }) }));
}

// The destination kinds of schemas/release-authorization.schema.json, as a pattern (a list of names would read as a merge call to tests/supervisor/release-boundary.test.mjs).
const RELEASE_KIND = /^(?:merge|merge-then-deploy|deploy|local-git-apply|local-folder-apply)$/;
const RELEASE_DIGEST = /^[A-Za-z0-9][A-Za-z0-9:._+/=-]{0,199}$/;
const RELEASE_COMMANDS = ['deploy', 'observe', 'check', 'rollback'];
const CHANGE_CLASS = /^[a-z][a-z0-9-]{0,79}$/;

/** The destination snapshot eligibility recorded (release/eligibility.mjs destinationSnapshot), or null when absent or unreadable. */
function releaseDestination(d) {
  if (!d || typeof d !== 'object' || !RELEASE_KIND.test(d.kind ?? '')) return null;
  return { environment: identifier.test(d.environment ?? '') ? d.environment : null, kind: d.kind,
    rollback: ['automatic', 'report-only'].includes(d.rollback) ? d.rollback : null,
    checkWindowMinutes: Number.isSafeInteger(d.checkWindowMinutes) ? d.checkWindowMinutes : null,
    commands: Array.isArray(d.commands) ? RELEASE_COMMANDS.filter((name) => d.commands.includes(name)) : [] };
}

/** What a release changes, by class and file count (release/classify.mjs); never the paths. Null when not recorded. */
function releaseChange(classification) {
  if (!classification || !Array.isArray(classification.classes) || !Array.isArray(classification.files)) return null;
  return { classes: classification.classes.filter((name) => CHANGE_CLASS.test(name ?? '')), files: classification.files.length };
}

/** The owner's latest Check the site now (release/health.mjs), or null when there was none. */
function releaseHealth(h) {
  if (!h || typeof h !== 'object' || !['checking', 'done'].includes(h.state)) return null;
  return { state: h.state, outcome: h.state === 'done' ? (['passed', 'failed', 'unknown'].includes(h.outcome) ? h.outcome : 'unknown') : null,
    startedAt: Number.isSafeInteger(h.startedAt) ? h.startedAt : null, checkedAt: Number.isSafeInteger(h.checkedAt) ? h.checkedAt : null };
}

/**
 * Stop all releases (AUTO_RELEASE.md 4.5): whether `<dataDir>/RELEASE-STOP` is set, and since when. `set` is null when
 * the file cannot be read: a stop is never assumed absent, so unknown is never shown as off.
 */
export function releaseStopState(dataDir) {
  try { return { set: true, since: statSync(join(dataDir, RELEASE_STOP)).mtimeMs }; }
  catch (error) { return error?.code === 'ENOENT' ? { set: false, since: null } : { set: null, since: null }; }
}

/**
 * Stop all releases from the dashboard (slice UI15): the same file `supervisor release-stop` writes, and nothing else.
 * It needs no work record and no SQLite, so it works while they cannot be read. Narrowing is always allowed and needs
 * no approval (AUTO_RELEASE.md section 3); removing the file is the owner's, by hand, and no route does it.
 */
export function stopAllReleases(dataDir, input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !['action', 'requestId'].includes(key)) ||
      input.action !== 'release-stop' || !/^[0-9a-f-]{36}$/i.test(input.requestId ?? '')) throw fail(400, 'Invalid dashboard command.');
  try { writeFileSync(join(dataDir, RELEASE_STOP), new Date(now).toISOString(), { flag: 'wx' }); }
  catch (error) {
    if (error.code === 'EEXIST') return { accepted: true, duplicate: true, action: 'release-stop' };
    throw fail(503, 'AIWorks could not write the release stop on this computer. Run supervisor release-stop instead.', `RELEASE-STOP: ${code(error.code) ?? 'write failed'}`);
  }
  return { accepted: true, duplicate: false, action: 'release-stop' };
}

const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,250}$/;

/**
 * Check the site now (OWNER_UI_V2 WP9, POST /api/v2/releases/check, after the caller check): one read-only `check` of a
 * settled release through release/health.mjs, which runs it only through the release runner under a grant that is valid
 * now and every release switch. The input names the release and nothing else, so no form can choose a destination, a
 * command or a grant. A refusal is 409 with release/health.mjs's own reason; nothing is changed by it.
 */
export async function checkRelease(dataDir, input, now = Date.now) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !['requestId', 'releaseId'].includes(key)) ||
      !/^[0-9a-f-]{36}$/i.test(input.requestId ?? '') || !RELEASE_ID.test(input.releaseId ?? '')) throw fail(400, 'Invalid dashboard command.');
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const config = readConfig(dataDir), store = new Store(join(dataDir, 'supervisor.db'));
  try {
    const result = await checkReleaseNow({ store, dataDir, config, id: input.releaseId, now, git: configuredGitCommand(dataDir) });
    if (!result.checked) throw fail(409, result.reason);
    return { accepted: true, outcome: result.outcome, checkedAt: result.checkedAt };
  } finally { store.close(); }
}

const DECISION_EVENTS = ['decision-answer', 'decision-snooze', 'decision-not-needed'];
export const decisionFeedback = (store, campaignId) =>
  store.all(`SELECT kind, payload, received_at FROM events WHERE campaign_id = ? AND kind IN (${DECISION_EVENTS.map(() => '?').join(', ')}) ORDER BY seq`,
    campaignId, ...DECISION_EVENTS);

/**
 * A step's open decision (OWNER_UI_V2 WP2), or null. Its question, options, suggestion, what continues and what happens
 * unanswered are served only when they came from a validated worker result field, and each passes the credential filter;
 * a stop without them is a free-text decision (`structured: false`) answered in the owner's own words. `id` binds every
 * answer, snooze and "did not need me" to this one stop. The owner's own words are never served back.
 */
const partView = (p) => ({ id: p.id, question: safeText(p.question, 500),
  options: p.options.map((o) => ({ id: o.id, label: safeText(o.label, 120), consequence: safeText(o.consequence, 500) })),
  suggestion: p.suggestion ? { option: p.suggestion.option, reason: safeText(p.suggestion.reason, 500) } : null });

export function decisionView(campaignId, task, feedback, now) {
  if (!isDecision(task)) return null;
  const id = decisionId(campaignId, task.task_id, task.blocked);
  const mine = feedback.filter((event) => event.payload?.taskId === task.task_id && event.payload?.decision === id);
  const d = structuredDecision({ decision: task.blocked.decision });
  const answer = mine.find((event) => event.kind === 'decision-answer');
  const until = Math.max(0, ...mine.filter((event) => event.kind === 'decision-snooze').map((event) => event.payload.until));
  // A stop without options still names what the worker asked (its validated ownerTrigger, filtered like the question):
  // a project without GitHub has no step issue to read it in.
  const asked = !d && /^owner-reserved: /.test(String(task.blocked.reason ?? '')) ? safeText(String(task.blocked.reason).slice('owner-reserved: '.length), 500) || null : null;
  return { id, structured: Boolean(d), question: d ? safeText(d.question, 500) : null, asked,
    options: d ? d.options.map((o) => ({ id: o.id, label: safeText(o.label, 120), consequence: safeText(o.consequence, 500) })) : [],
    // Sub-questions (aiworks-work #2): the owner may answer some and leave the others open.
    parts: d?.parts ? d.parts.map(partView) : null,
    suggestion: d?.suggestion ? { option: d.suggestion.option, reason: safeText(d.suggestion.reason, 500) } : null,
    continues: d?.continues ? safeText(d.continues, 500) : null, unanswered: d?.unanswered ? safeText(d.unanswered, 500) : null,
    answered: answer ? { at: answer.received_at, option: answer.payload.option ?? null, parts: answer.payload.parts ?? null } : null,
    snoozedUntil: until > now ? until : null, notNeeded: mine.some((event) => event.kind === 'decision-not-needed') };
}

/**
 * AW-016: the decisions AIWorks answered itself with the worker's reversible suggestion, newest first, while their step's
 * result is not accepted or merged yet, so the owner can still change them. Question, options and reason come from the
 * validated decision recorded with the answer and pass the same filter as an open decision's. One line per decision: a
 * decision the owner changed since shows the answer in force (`changed`), and `answer` is the record a change binds to.
 */
export function autoAnswers(store, campaignId, taskRows) {
  // Shown while the step's result is still being made; once it is done the owner meets the choice in its Review.
  const open = new Set(taskRows.filter((task) => !['done', 'cancelled'].includes(task.state)).map((task) => task.task_id));
  const seen = new Set(), out = [];
  for (const row of store.all("SELECT seq, at, kind, detail FROM journal WHERE campaign_id = ? AND kind IN ('decision-answered', 'decision-changed') ORDER BY seq DESC LIMIT 200", campaignId)) {
    const detail = row.detail ?? {};
    if (!open.has(detail.task) || seen.has(detail.decision ?? row.seq)) continue;
    seen.add(detail.decision ?? row.seq);
    const answer = autoAnswer(row);
    if (answer) out.push(answer);
  }
  return out;
}

/**
 * AW-017: the questions AI workers stopped a step for that AIWorks settled itself, by step, newest first (at most five
 * each): answered with one of the recorded options (`answered`, with the reason when it was the worker's suggestion) or
 * sent back to the worker to decide within the approved plan (`sent-back`). From the journal; every text through safeText.
 */
export function handledQuestions(store, campaignId) {
  const out = new Map();
  for (const row of store.all("SELECT seq, at, kind, detail FROM journal WHERE campaign_id = ? AND kind IN ('decision-answered', 'decision-sent-back') ORDER BY seq DESC LIMIT 200", campaignId)) {
    const detail = row.detail ?? {};
    if (typeof detail.task !== 'string') continue;
    const answer = row.kind === 'decision-answered' && detail.auto === true ? autoAnswer(row) : null;
    const entry = row.kind === 'decision-sent-back'
      ? { at: row.at, handling: 'sent-back', question: typeof detail.question === 'string' && detail.question.trim() ? safeText(detail.question, 500) : null, chosen: null, reason: null }
      : answer ? { at: row.at, handling: 'answered', question: answer.question, chosen: answer.chosen, reason: answer.reason } : null;
    if (!entry) continue;
    const list = out.get(detail.task) ?? [];
    if (list.length < 5) list.push(entry);
    out.set(detail.task, list);
  }
  return out;
}

/**
 * One journaled decision AIWorks answered itself with its suggestion, or the owner's later change of one, as the owner
 * reads it; null for any other answer.
 */
function autoAnswer(row) {
  const detail = row.detail ?? {}, changed = row.kind === 'decision-changed';
  // A decision with parts is listed whoever answered it, so the owner can still answer the parts left open.
  const d = detail.auto || changed || detail.parts ? recordedDecision(detail) : null;
  if (d?.parts) {
    // A decision answered part by part: each part with its answer in force and who gave it, or open.
    const answers = answersOf(detail);
    const parts = d.parts.map((p) => {
      const chosen = p.options.find((o) => o.id === answers[p.id]?.option);
      return { ...partView(p), option: chosen?.id ?? null, chosen: chosen ? safeText(chosen.label, 120) : null, by: chosen ? answers[p.id].by : null };
    });
    return { taskId: detail.task, at: row.at, question: safeText(d.question, 500), chosen: parts.filter((p) => p.chosen).map((p) => p.chosen).join('; ') || 'Left open',
      reason: null, others: [], changed, decision: typeof detail.decision === 'string' ? detail.decision : null, answer: row.seq ?? null, option: null, options: [], parts };
  }
  const chosen = d?.options.find((o) => o.id === detail.option);
  if (!chosen) return null;
  return { taskId: detail.task, at: row.at, question: safeText(d.question, 500), chosen: safeText(chosen.label, 120),
    reason: !changed && d.suggestion && d.suggestion.option === chosen.id ? safeText(d.suggestion.reason, 500) : null,
    others: d.options.filter((o) => o.id !== chosen.id).map((o) => safeText(o.label, 120)),
    changed, decision: typeof detail.decision === 'string' ? detail.decision : null, answer: row.seq ?? null, option: chosen.id,
    options: d.options.map((o) => ({ id: o.id, label: safeText(o.label, 120) })) };
}

/** AW-016: the latest decision on this step that AIWorks answered itself, so the owner sees it when accepting its result. */
function stepAutoAnswer(store, campaignId, taskId) {
  for (const row of store.all("SELECT seq, at, kind, detail FROM journal WHERE campaign_id = ? AND kind IN ('decision-answered', 'decision-changed') AND json_extract(detail, '$.task') = ? ORDER BY seq DESC LIMIT 20", campaignId, taskId)) {
    const answer = autoAnswer(row);
    if (answer) return answer;
  }
  return null;
}

/**
 * Review of one step's result (OWNER_UI_V2 WP4), or null before any head was verified. Each acceptance criterion of the
 * step with what the independent verifier checked and saw, from the validated fields of its accepted verification of
 * exactly the verified head and report (result-review.mjs); a criterion it did not report is "not checked". The verdict
 * summary, findings and where the owner's eyes matter are bounded and pass the credential filter; never a raw log.
 * `canAccept` and `canRequestChanges` are the server's: applyResultReview checks every binding again. A local result is
 * accepted by Apply under its own rules, so it offers only Request changes here. `acceptance` is the project's mode
 * (AW-015) and `awaitsAcceptance` says the merge gate holds this checked version until the owner accepts it or asks for
 * changes: a Needs you item. `records` and `acceptance` let a view of many steps read each campaign's review records
 * (result-review.mjs reviewRecords) and each project's acceptance mode once; by default they are read for this step.
 */
export function resultReview(store, c, task, spec, config = {}, { records = reviewRecords(store, c.id), acceptance = (project) => acceptanceMode(store, project) } = {}) {
  const review = reviewOf(store, c, task, spec, config, records, acceptance);
  // Whether Review offers a preview of this checked version (WP7), and why not when it does not. `runtime` says whether
  // opening it starts the version's own server, which the operator declared for this project (preview-server.mjs). A
  // declaration that is malformed or asks for what is not built offers no preview, and says why.
  if (!review) return review;
  const declared = serverPreviewDeclaration(config, projectOf(c.declaration)), support = previewSupport(task, spec, review);
  const refused = declared?.error && support.available ? { available: false, reason: declared.error } : {};
  return { ...review, preview: { ...support, ...refused, runtime: declared ? 'server' : 'static' } };
}

function reviewOf(store, c, task, spec, config, records, acceptanceOf) {
  if (!task?.verified_sha) return null;
  const local = isLocalTarget(c.declaration), commit = spec?.deliverable === 'commit';
  const limits = effectiveLimits(store, c.declaration);
  const roundsLeft = limits.maxRepairRounds === null ? null : Math.max(0, limits.maxRepairRounds - task.repair_rounds);
  const base = { verifiedSha: task.verified_sha, local, commit, repairRounds: task.repair_rounds, roundsLeft, criteria: [], findings: [], eyesOn: [],
    unresolved: null, summary: null, reportDigest: null, acceptedAt: null, requestedAt: null, mergeGate: null, canAccept: false, canRequestChanges: false,
    acceptance: local ? null : acceptanceOf(c.declaration.target.repository), awaitsAcceptance: false,
    autoDecision: stepAutoAnswer(store, c.id, task.task_id) };
  if (task.state !== 'done') {
    // Reopened at the owner's request: the earlier result and its check stay in the record, and the new head is checked again.
    const reopened = (task.findings ?? []).find((finding) => finding?.id === OWNER_CHANGES);
    return reopened ? { ...base, state: 'changes-requested', from: reopened.verified, criterion: reopened.criterion ?? null, stalled: Boolean(task.blocked) } : null;
  }
  const v = verifiedReview(task);
  if (!v) return { ...base, state: 'no-evidence' };
  const requested = records.pendingChanges(task.task_id, task.verified_sha);
  const merged = !local && records.mergedHead(task.task_id, task.verified_sha);
  // Accepted only with the report this head was checked with, as the merge gate counts it (result-review.mjs).
  const accepted = records.acceptedHead(task.task_id, task.verified_sha, v.reportDigest);
  const criteria = criterionEvidence(spec?.acceptance, v).map((item) => ({ criterion: item.criterion, text: safeText(item.text, 300), result: item.result,
    check: item.check === null ? null : safeText(item.check, 300), evidence: item.evidence === null ? null : safeText(item.evidence, 500) }));
  const unresolved = unresolvedOf(criteria, v), open = ['registered', 'finished'].includes(c.control), gate = mergeSettings(config);
  return { ...base, state: requested ? 'changes-requested' : merged ? 'merged' : accepted ? 'accepted' : 'ready', from: requested ? task.verified_sha : null,
    criterion: requested?.payload?.criterion ?? null, requestedAt: requested?.received_at ?? null, reportDigest: v.reportDigest,
    summary: safeText(v.verdictSummary ?? v.summary, 500), criteria, unresolved,
    findings: v.findings.slice(0, 30).map((f) => ({ id: safeText(f.id, 40), severity: f.severity === 'blocking' ? 'blocking' : 'non-blocking', description: safeText(f.description, 500) })),
    eyesOn: (Array.isArray(v.eyesOn) ? v.eyesOn : []).slice(0, 8).map((item) => safeText(item, 500)),
    acceptedAt: accepted?.received_at ?? null,
    mergeGate: local ? null : gate.enabled && gate.repositories.has(String(c.declaration.target.repository).toLowerCase()) ? 'on' : 'off',
    canAccept: open && !local && !requested && !merged && !accepted && !unresolved.failed && !unresolved.blocking,
    canRequestChanges: open && commit && !requested && !merged && roundsLeft !== 0,
    awaitsAcceptance: open && !local && commit && base.acceptance === 'owner' && !requested && !merged && !accepted };
}

/**
 * A report the supervisor recorded in the local work list (controller.mjs recordLocalReview, AIWorks's own repository
 * with local main trusted): the step's published link names a work item, and that item holds the supervisor's comment
 * for exactly this campaign, step and report digest. Null otherwise: an `aiworks-work:` link alone is never taken as a
 * report, and a report is never a merge or an acceptance. { number, at } names the item and when the report was recorded.
 */
function localReport(store, campaignId, task, spec) {
  const number = /^aiworks-work:([1-9]\d{0,8})$/.exec(task.pr_url ?? '')?.[1];
  if (!number || task.state !== 'done' || spec?.deliverable !== 'report') return null;
  const digest = createHash('sha256').update(String(task.result?.report ?? ''), 'utf8').digest('hex');
  let row = null;
  try {
    row = store.get("SELECT created_at FROM work_item_comments WHERE item_number = ? AND idempotency_key = ? AND author_kind = 'supervisor'",
      Number(number), `${campaignId}:${task.task_id}:report:${digest}`);
  } catch { row = null; }
  return row ? { number: Number(number), at: row.created_at } : null;
}

/**
 * A report kept on this computer for the project that started the campaign (campaign.mjs reportPublication 'local',
 * controller.mjs): the step's published link is exactly `aiworks-report:<campaign>/<step>`, and the caller reads the
 * verified text through the campaign API's report route (remote-campaigns.mjs campaignReports). Where it went is
 * recorded, so it is never an «unrecorded» result; it is never a merge or an acceptance either.
 */
function keptReport(declaration, campaignId, task, spec) {
  return declaration?.reportPublication === 'local' && task.state === 'done' && spec?.deliverable === 'report'
    && task.pr_url === `aiworks-report:${campaignId}/${task.task_id}`;
}

/**
 * A checked local review of AIWorks's own repository (controller.mjs recordLocalReview): the finished step's published
 * link names a `review` work item the supervisor recorded for exactly this campaign and step. Its address is the work
 * list's own dashboard route, never a path on this computer. Null otherwise: an `aiworks-work:` link alone is never taken
 * as a review, and a review is never a merge or an acceptance.
 */
function localReviewAddress(store, campaignId, task) {
  const number = /^aiworks-work:([1-9]\d{0,8})$/.exec(task.pr_url ?? '')?.[1];
  if (!number || task.state !== 'done') return null;
  let row = null;
  try {
    row = store.get("SELECT number FROM work_items WHERE number = ? AND kind = 'review' AND author_kind = 'supervisor' AND campaign_id = ? AND task_id = ?",
      Number(number), campaignId, task.task_id);
  } catch { row = null; }
  return row ? `#/worklist/${number}` : null;
}

/**
 * The merge recorded for exactly this step's verified commit and published link: a pull request merged on GitHub, or a
 * local review the local merge gate merged into local main (merge.mjs recordLocal, `local: true`).
 */
export function mergeReceipt(task, rows) {
  const row = rows.find(({ detail }) => detail?.task === task.task_id && detail.sha === task.verified_sha &&
    (detail.originalUrl ?? detail.url) === task.pr_url && /^[a-f0-9]{40}$/.test(detail.sha ?? '') &&
    /^[a-f0-9]{40}$/.test(detail.mergeCommit ?? '') &&
    (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(detail.url ?? '') || (detail.local === true && /^aiworks-work:[1-9]\d{0,8}$/.test(detail.url ?? ''))));
  if (!row) return null;
  const d = row.detail;
  return { sha: d.sha, originalUrl: d.originalUrl ?? d.url, url: d.url, mergeCommit: d.mergeCommit,
    mergedAt: Number.isSafeInteger(d.mergedAt) ? d.mergedAt : row.at };
}

/**
 * A campaign's finished checks, read once from its operations (newest first): how often each step's check rejected it,
 * and when each commit last passed, by `task/sha`.
 */
function checkerVerdicts(ops) {
  const rejections = new Map(), acceptedAt = new Map();
  for (const op of ops.filter((item) => item.kind === 'verify' && item.state === 'finished')) {
    const verdict = op.outcome?.class === 'result' ? op.outcome.value?.verdict ?? op.outcome.value?.result : null;
    if (verdict === 'rejected') rejections.set(op.task_id, (rejections.get(op.task_id) ?? 0) + 1);
    const key = `${op.task_id}/${op.target_sha}`;
    if (verdict === 'accepted' && Number.isSafeInteger(op.updated_at)) acceptedAt.set(key, Math.max(acceptedAt.get(key) ?? 0, op.updated_at));
  }
  return { rejections, acceptedAt };
}

const stepStats = (stats, rejections, taskId) => ({ ...(stats.get(taskId) ?? { runs: 0, runningRuns: 0, retries: 0 }),
  checkerRejections: rejections.get(taskId) ?? 0 });

/** Each AI worker a piece of work may use, in its order: whether it runs, waits or is unavailable and why, from status only. */
function workProviders(status, taskRows, operations, now, config = null) {
  const order = status.executorOrder;
  return [...order, ...['codex-cli', 'claude-cli', 'cursor-cli'].filter((kind) => !order.includes(kind))].map((kind) => {
    const wait = status.executorWaits.find((item) => item.executor_kind === kind);
    const legacyWait = !wait && order.length === 1 ? taskRows.find((task) => task.retry_at > now && String(task.last_error ?? '').startsWith('quota:')) : null;
    return { kind, priority: order.includes(kind) ? order.indexOf(kind) + 1 : null,
      state: !order.includes(kind) ? 'not-configured' : operations.some((op) => (op.executor_kind ?? 'claude-cli') === kind) ? 'running'
        : wait ? wait.retry_at === null ? 'unavailable' : wait.retry_at > now ? 'cooldown' : 'retry-due' : legacyWait ? 'cooldown' : 'idle',
      reason: code(wait?.reason?.split(':')[0]) ?? (legacyWait ? 'quota' : null),
      availabilityReason: /extensions|configuration/.test(wait?.reason ?? '') ? 'Local CLI configuration needs adapter review'
        : /not configured/.test(wait?.reason ?? '') ? 'CLI command is not configured on this PC'
        : /absolute GitHub CLI/.test(wait?.reason ?? '') ? 'Repository reader requires a configured GitHub CLI'
        : /^web acceptance/.test(wait?.reason ?? '') ? 'The browser worker needs Chrome and chrome-devtools-mcp configured on this PC'
          : /sandbox is unavailable/.test(wait?.reason ?? '') ? 'Native sandbox is unavailable on this host'
            : /sandbox setup failed|sandbox probe|could not start any local process/.test(wait?.reason ?? '') ? 'Codex sandbox could not start a local process (its runtime is locked by another Codex session on this host); retried automatically after the wait' : null,
      credits: /credits\/billing/.test(wait?.reason ?? ''), retryAt: wait?.retry_at ?? legacyWait?.retry_at ?? null,
      hostLimit: kind === 'cursor-cli' && process.platform === 'win32' ? 'Cursor native sandbox does not support Windows' : null,
      roleLimit: roleUnavailableReason({ kind }, 'implementer', 'commit', undefined, false, { agyCodeRoles: agyCodeRoles(config) }) };
  });
}

/**
 * The runs of a piece of work in a project without GitHub (Overview's token breakdown, Settings › AI workers and Usage),
 * built from the same status, operations and per-step builders as a GitHub campaign's, each read once for all its steps.
 * `project` is the connected project's id (its route), `projectName` the owner's name of it. Only runs, tokens, models and
 * AI workers: its plan, steps and results are work.mjs's (workView `local`), and it has no repository, issue or pull request.
 */
function localRuns(store, c, now, config, projectOf) {
  const id = c.id, status = campaignStatus(store, id, now, { config, selfHostingConfig: null });
  const statusOf = new Map(status.tasks.map((item) => [item.id, item]));
  const taskRows = store.tasks(id), operations = store.openOperations(id);
  const ops = store.all('SELECT id, task_id, kind, executor_kind, state, target_sha, outcome, routing, created_at, updated_at FROM operations WHERE campaign_id = ? ORDER BY created_at DESC, seq DESC', id);
  const { rejections } = checkerVerdicts(ops), stats = runStats(ops);
  const specs = new Map(c.declaration.tasks.map((task) => [task.id, task]));
  const owner = projectOf(c.declaration.target.projectId);
  return { id, project: owner?.id ?? null, projectName: owner?.name ? safeText(owner.name, 120) : null,
    title: safeText(c.declaration.envelope?.outcome ?? c.declaration.purpose ?? id, 300), shortTitle: c.declaration.title ? safeText(c.declaration.title, 60) : null, control: c.control,
    controllerRevision: status.controller.codeRevision, budget: status.budget,
    runsUsed: status.runsUsed, maxWorkerRuns: status.maxWorkerRuns,
    usageToday: usageToday(ops, now),
    usage: status.usage,
    executors: (c.declaration.executor.providers ?? [c.declaration.executor]).map((item) => code(item.kind)),
    providers: workProviders(status, taskRows, operations, now, config),
    agents: operations.map((op) => ({ id: op.id, taskId: op.task_id, executor: code(op.executor_kind), state: op.state })),
    tasks: taskRows.map((task) => ({ id: task.task_id, title: safeText(specs.get(task.task_id)?.title ?? task.task_id),
      outcome: specs.get(task.task_id)?.outcome ? safeText(specs.get(task.task_id).outcome) : null, state: task.state,
      dependsOn: specs.get(task.task_id)?.dependsOn ?? [], stats: stepStats(stats, rejections, task.task_id),
      signature: statusOf.get(task.task_id)?.signature ?? null, routing: stepRouting(statusOf.get(task.task_id)), usage: statusOf.get(task.task_id)?.usage ?? emptyUsage() })) };
}

export function supervisorSnapshot(dataDir, now = Date.now(), { since, textChecks } = {}) {
  const path = join(dataDir, 'supervisor.db');
  if (!existsSync(path)) return { available: false, message: 'AIWorks has no work records on this computer yet.', campaigns: [], projectUsage: [], local: [], localUsage: [], activity: [] };
  let store;
  try {
    store = new Store(path, { readOnly: true });
    store.db.exec('BEGIN');
    // The supervisor's config, so each step's wait names the same admission check the controller applies (scheduler on or off).
    const config = readConfig(dataDir);
    // Each project's acceptance mode, read once for every step of every campaign in it (AW-015).
    const modes = new Map(), acceptance = (project) => {
      if (!modes.has(project)) modes.set(project, acceptanceMode(store, project));
      return modes.get(project);
    };
    // Work in a project without GitHub has no repository, issue or pull request: its project screens show it from
    // work.mjs (workView `local`), never as a GitHub campaign here (OWNER_WORKSPACE S12). Only its runs, tokens, models and
    // AI workers are served, apart, as `local` (localRuns), so nothing counts them twice.
    const all = store.all("SELECT id FROM campaigns ORDER BY CASE WHEN control IN ('finished', 'cancelled') THEN 1 ELSE 0 END, created_at")
      .map(({ id }) => store.campaign(id));
    // What names each piece of work in owner words, where AIWorks-written text would otherwise show its id.
    const workNames = new Map(all.map((c) => [c.id, `“${safeText(c.declaration.envelope?.outcome ?? c.declaration.purpose ?? 'another piece of work')}”`]));
    let owners = null;
    const projectOf = (overlayId) => {
      if (!owners) {
        try {
          owners = new Map(store.all('SELECT o.id AS overlay, p.id, p.name FROM project_overlays o JOIN projects p ON p.id = o.project_id')
            .map((row) => [row.overlay, { id: row.id, name: row.name }]));
        } catch { owners = new Map(); }
      }
      return owners.get(overlayId) ?? null;
    };
    const local = all.filter((c) => isLocalTarget(c.declaration)).map((c) => localRuns(store, c, now, config, projectOf));
    // A finished or cancelled campaign's view changes only with its own records, so it is kept between requests and
    // rebuilt when its version, journal, events, task or operation rows or the config change. Hundreds of settled
    // campaigns otherwise rebuild their status on every request and the page stops answering.
    const marks = settledMarks(store), configStamp = createHash('sha256').update(JSON.stringify(config ?? null)).digest('base64');
    const campaignView = (c) => {
      const id = c.id;
      // Connections reads trusted main once; this per-campaign view does not use that field.
      const status = campaignStatus(store, id, now, { config, selfHostingConfig: null });
      const statusOf = new Map(status.tasks.map((item) => [item.id, item]));
      const taskRows = store.tasks(id);
      // The campaign's records, each read once for all its steps: its review records (merges, the owner's change
      // requests and acceptances) and every operation, newest first. Nothing below reads them again per step.
      const records = reviewRecords(store, id), merged = records.merged();
      const ops = store.all('SELECT id, task_id, kind, executor_kind, state, target_sha, outcome, routing, created_at, updated_at FROM operations WHERE campaign_id = ? ORDER BY created_at DESC, seq DESC', id);
      const opsById = new Map(ops.map((op) => [op.id, op])), reads = readingRecords(store, id, ops);
      const feedback = decisionFeedback(store, id);
      const specs = new Map(c.declaration.tasks.map((task) => [task.id, task]));
      const operations = store.openOperations(id);
      // Verifier rejections per task: a churn signal for the owner, not a limit. And when each commit passed the check:
      // the latest finished check that accepted it, by task and commit (a delegated merge that waits too long, #139).
      const { rejections, acceptedAt } = checkerVerdicts(ops);
      const histories = stepHistories(store, id, ops);
      const waits = mergeWaits(store, id, taskRows);
      const riskOf = stepRisks(ops, c.declaration);
      const stats = runStats(ops);
      const paused = c.control === 'paused' ? store.get("SELECT at, detail FROM journal WHERE campaign_id = ? AND kind = 'paused' ORDER BY seq DESC LIMIT 1", id) : null;
      // Latest finished attempt per task: the worker's own verdict, not the protocol class alone.
      const lastOutcome = (taskId) => {
        const op = ops.find((item) => item.task_id === taskId && item.state === 'finished');
        if (!op?.outcome) return null;
        const terminal = op.outcome.class === 'result' ? op.outcome.value?.result ?? op.outcome.value?.verdict ?? null : null;
        return { role: op.kind === 'verify' ? 'Verifier' : 'Implementer', executor: code(op.executor_kind), at: op.updated_at,
          outcome: code(op.outcome.class), terminal: code(terminal), refunded: op.outcome.refunded === true,
          blockingFindings: op.outcome.class === 'result' && Array.isArray(op.outcome.value?.findings) ? op.outcome.value.findings.filter((f) => f?.severity === 'blocking').length : null,
          reason: op.outcome.class === 'unavailable' ? 'executor-unavailable' : op.outcome.class === 'result' ? null : code(op.outcome.class) };
      };
      return { id, version: c.version, authorizationVersion: c.authorization_version, scopeDigest: c.scope_digest,
        repository: c.declaration.target.repository, trackingUrl: `https://github.com/${c.declaration.target.repository}/issues/${c.declaration.target.trackingIssue}`,
        trackingIssue: c.declaration.target.trackingIssue, purpose: c.declaration.purpose ? safeText(c.declaration.purpose) : null,
        // The goal's short title for Home (HOME_V2.md), when the declaration has one; Home words a fallback otherwise.
        shortTitle: c.declaration.title ? safeText(c.declaration.title, 60) : null, goalOutcome: c.declaration.envelope?.outcome ? safeText(c.declaration.envelope.outcome) : null,
        // Who paused it and when: the pause reason is owner/operator command text, never worker output.
        pausedAt: paused?.at ?? null, pausedReason: paused ? ownerPauseReason(pauseText(paused.detail?.reason), new Map([...workNames, [id, 'this work']])) : null,
        control: c.control, status: status.status, readiness: status.readiness, controllerLive: status.controller.live,
        // When the campaign was registered: a campaign no supervisor has picked up yet gets a grace period from it.
        registeredAt: c.created_at,
        controllerRevision: status.controller.codeRevision, leaseExpiresAt: status.controller.leaseExpiresAt,
        nextWakeupAt: status.nextWakeupAt, blocker: code(status.blocker?.kind), livenessDefect: status.livenessDefect,
        // Why dispatch stopped, rebuilt from supervisor-known fields only (stored reasons can quote worker text).
        stopReasons: taskRows.filter((task) => task.blocked && task.state !== 'done').map((task) => `${task.task_id}: ${stopReason(task)}`),
        budget: status.budget,
        // AW-018: the newest update of the project's own folder, codes only (owner.mjs words it).
        folder: status.folder ?? null,
        nextAction: publicNextAction(c, status, taskRows, operations), lastProgressAt: status.lastProgressAt,
        controllerState: status.readiness,
        release: { mode: status.release.mode, enabled: status.release.enabled, complete: status.release.complete ?? false,
          expected: status.release.expected ?? [], authorized: status.release.authorized ?? false },
        waitingReason: status.phase === 'provider-wait' ? 'provider-availability' : null,
        // Budget and executor-selection text is deterministic; other blockers can contain native/worker errors.
        blockerClass: code(status.blocker?.class),
        blockerReason: status.blocker ? ['budget', 'executors'].includes(status.blocker.kind) ? safeText(String(status.blocker.reason ?? ''), 300) : `Recovery required: ${code(status.blocker.kind) ?? 'blocked'}` : null,
        blockerAction: status.blocker ? ['budget', 'executors'].includes(status.blocker.kind) ? safeText(String(status.blocker.requestedAction ?? ''), 300) : 'Inspect local supervisor status, resolve the recorded blocker, then recheck.' : null,
        controls: workControls(c.control),
        slots: effectiveLimits(store, c.declaration).slots, phase: status.phase,
        // The goal's limits in force, and its approved versions with what each changed (Project settings, Overview).
        // repairRoundsFrom: 'goal' (its declaration), 'project' (Project settings) or 'default' (3), AW-002.
        limits: limitsOf(effectiveLimits(store, c.declaration)), repairRoundsFrom: repairRoundsSource(c.declaration, projectLimitsOf(store, c.declaration)),
        versions: goalVersions(store, c),
        runsUsed: status.runsUsed, maxWorkerRuns: status.maxWorkerRuns,

        // What its runs that finished today reported (Home's reported tokens today).
        usageToday: usageToday(ops, now),

        usage: status.usage,
        executors: (c.declaration.executor.providers ?? [c.declaration.executor]).map((item) => code(item.kind)),
        providers: workProviders(status, taskRows, operations, now, config),
        instructions: store.all("SELECT * FROM events WHERE campaign_id = ? AND kind = 'agent-instruction' ORDER BY seq DESC LIMIT 30", id).map((event) => {
          const p = event.payload, task = taskRows.find((item) => item.task_id === p.taskId);
          return { id: event.seq, taskId: p.taskId, role: p.role, text: textChecks?.read(p.text, 2000).text ?? safeText(p.text, 2000), at: event.received_at,
            status: p.delivery ? 'attached' : p.authorizationVersion !== c.authorization_version || p.scopeDigest !== c.scope_digest ? 'outdated'
              : ['done', 'verified'].includes(task?.state) || ['cancelled', 'cancel-requested', 'finished'].includes(c.control) ? 'undelivered' : 'queued',
            operationId: p.delivery?.operationId ?? null, attachedAt: p.delivery?.at ?? null,
            // Who read it: the worker whose prompt carried it, and how that worker's run ended.
            ...(() => {
              const op = p.delivery?.operationId ? opsById.get(p.delivery.operationId)
                ?? store.get('SELECT executor_kind, state, outcome FROM operations WHERE id = ?', p.delivery.operationId) : null;
              return { executor: code(op?.executor_kind), runState: code(op?.state),
                runOutcome: code(op?.outcome?.class === 'result' ? op.outcome.value?.result ?? op.outcome.value?.verdict : op?.outcome?.class) };
            })() };
        }),
        autoDecisions: autoAnswers(store, id, taskRows),
        // AW-016: the controller's own record of an unchecked published head, so the page never promises a check the
        // controller will not run: `checked` once it went back to the checker, `left` when it was left for the owner.
        uncheckedRecheck: Object.fromEntries(store.all("SELECT kind, payload FROM events WHERE campaign_id = ? AND kind IN ('unchecked-recheck', 'unchecked-recheck-skipped')", id)
          .map((event) => [`${event.payload?.taskId}:${event.payload?.headSha}`, event.kind === 'unchecked-recheck' ? 'checked' : 'left'])),
        tasks: taskRows.map((task) => ({ id: task.task_id, title: safeText(specs.get(task.task_id)?.title),
          risk: riskOf(specs.get(task.task_id)),
          decision: decisionView(id, task, feedback, now),
          review: resultReview(store, c, task, specs.get(task.task_id), config, { records, acceptance }),
           mergeReceipt: mergeReceipt(task, merged),
          // Why the merge gate holds this verified head, as a code (mergeWaitCode); null when it never held it.
          mergeWait: waits.get(task.task_id) ?? null,
          localReport: localReport(store, id, task, specs.get(task.task_id)),
          keptReport: keptReport(c.declaration, id, task, specs.get(task.task_id)),
          outcome: specs.get(task.task_id)?.outcome ? safeText(specs.get(task.task_id).outcome) : null,
          deliverable: code(specs.get(task.task_id)?.deliverable), verifierRejections: rejections.get(task.task_id) ?? 0,
          version: task.version, issueUrl: `https://github.com/${c.declaration.target.repository}/issues/${specs.get(task.task_id)?.issue}`,
          state: task.state, attempts: task.attempts, repairRounds: task.repair_rounds,
          waitingReason: publicTaskWait(task, specs.get(task.task_id)),
          requiresMergedDependencies: specs.get(task.task_id)?.requiresMergedDependencies === true,
          blocked: code(task.blocked?.class), blockedReason: task.blocked ? stopReason(task) : null,
          errorClass: code(String(task.last_error ?? '').split(':')[0]),
          retryAt: task.retry_at, dependsOn: specs.get(task.task_id)?.dependsOn ?? [], resultUrl: ownResultLink(task.pr_url, c.declaration.target.repository, specs.get(task.task_id)) ?? localReviewAddress(store, id, task),
          headSha: task.head_sha, verifiedSha: task.verified_sha, lastOutcome: lastOutcome(task.task_id),
          // Passed only when the accepted check of this head passed every criterion with no blocking finding (result-review.mjs).
          checkPassed: passedCheck(task, specs.get(task.task_id)?.acceptance),
          // When the verified commit passed the check. Without a recorded check run, when the step last changed, which is
          // never earlier, so a wait is never overstated.
          verifiedAt: task.verified_sha ? acceptedAt.get(`${task.task_id}/${task.verified_sha}`) ?? task.updated_at : null,
          // Why it waits, from status (UI11); a stop in §7.7 words and its own attempts and events (OWNER_WORKSPACE S5).
          wait: stepWait(task, statusOf.get(task.task_id)?.wait, c.control),
          stopped: stepStopped(task, safeText(specs.get(task.task_id)?.outcome ?? specs.get(task.task_id)?.title ?? task.task_id),
            `https://github.com/${c.declaration.target.repository}/issues/${specs.get(task.task_id)?.issue}`),
          history: histories.get(task.task_id) ?? { attempts: [], events: [] },

          stats: stepStats(stats, rejections, task.task_id),

          signature: statusOf.get(task.task_id)?.signature ?? null, routing: stepRouting(statusOf.get(task.task_id)),
          usage: statusOf.get(task.task_id)?.usage ?? emptyUsage(),
          // SCOPED_READING (UI18): the rule a returned change broke and what the next attempt was given; null before READ3.
          reading: stepReading(store, id, task.task_id, statusOf.get(task.task_id)?.reading, reads) })),
        agents: operations.map((op) => {
          const beat = heartbeat(dataDir, op.run_dir);
          return { id: op.id, taskId: op.task_id, role: op.kind === 'verify' ? 'Verifier' : 'Implementer',
            executor: code(op.executor_kind) ?? (c.declaration.executor.kind === 'cli-chain' ? 'unknown' : code(c.declaration.executor.kind)),
            state: op.state, startedAt: op.created_at, heartbeatAt: beat, outputAt: outputAt(dataDir, op.run_dir),
            heartbeatState: beat === null ? 'unknown' : now - beat < 90_000 ? 'recent' : 'stale',
            progress: workerProgress(dataDir, op) };
        }) };
    };
    const campaigns = all.filter((c) => !isLocalTarget(c.declaration)).map((c) => {
      if (!SETTLED.has(c.control)) return campaignView(c);
      const key = [c.version, c.updated_at, marks.journal.get(c.id) ?? 0, marks.events.get(c.id) ?? 0, marks.tasks.get(c.id) ?? '', marks.operations.get(c.id) ?? '', configStamp].join('|');
      const slot = `${path}|${c.id}`, kept = settledViews.get(slot);
      if (kept?.key === key) return structuredClone(kept.view);
      const view = campaignView(c);
      settledViews.set(slot, { key, view: structuredClone(view) });
      return view;
    });
    const activity = store.all("SELECT seq, campaign_id, at, kind, detail FROM journal WHERE kind NOT IN ('event-dashboard-command', 'lease-acquired', 'cancel-settled') ORDER BY seq DESC LIMIT 80").map((item) =>
      publicEvent(item, typeof item.detail?.op === 'string' ? store.get('SELECT * FROM operations WHERE id = ?', item.detail.op) : null));
    const recent = recentEvents(store, since, now);
    const releases = recordedReleases(store, { config: readConfig(dataDir), stop: releaseStopped(dataDir), now });
    const goals = goalControls(store);
    // aiworks#18: a stopped supervisor, with its last lease renewal, for the owner view to lead with.
    const controller = supervisorLiveness(store, { now, leaseMs: readConfig(dataDir).leaseMs ?? DEFAULTS.leaseMs, stopRequested: existsSync(join(dataDir, 'STOP')) });
    store.db.exec('COMMIT');
    const view = coordinatorView(store, readConfig(dataDir), now);
    // `reading`: the request reader holds a live lease, so a waiting request is known to be picked up (aiworks#11 review 4 F12).
    const reading = Boolean(store.get('SELECT 1 AS live FROM leases WHERE campaign_id = ? AND expires_at > ?', COORDINATOR_LANE, now));
    // A reply's text and its proposed campaign are separate results, each checked on its own (coordinatorView).
    const shown = (text) => (text ? textChecks?.read(text, 61000).text ?? safeText(text, 61000) : null);
    const shownReply = (message) => {
      if (message.replyWithheld) return WITHHELD_REPLY;
      const text = message.replyBody ? shown(ownerReply(message.replyBody, workNames)) : null;
      return text === '[sensitive content omitted]' ? WITHHELD_REPLY : text;
    };
    const coordinator = { configured: view.configured, configError: view.configError ? safeText(view.configError, 300) : null, reading,
      blocked: view.blocked ? safeText(view.blocked, 300) : null, reportTo: view.reportTo ?? null, runsToday: view.runsToday ?? 0, maxRunsPerDay: view.maxRunsPerDay ?? null,
      messages: view.messages.map((m) => ({ id: m.id, threadId: m.threadId, text: textChecks?.read(m.text, 4000).text ?? safeText(m.text, 4000), source: safeText(m.source, 80), state: code(m.state),
        receivedAt: m.receivedAt, readAt: m.readAt, answeredAt: m.answeredAt, failure: code(m.failure), retryAt: m.retryAt, attempts: m.attempts,
        repository: m.repository, replyBody: shownReply(m), replyCampaign: shown(m.replyCampaign),
        replyState: code(m.replyState), replyUrl: githubLink(m.replyUrl),
        progress: m.state === 'read' ? (() => {
          const run = view.runs.find((item) => item.id === m.runId);
          return run ? workerProgress(dataDir, { executor_kind: 'claude-cli', workspace: run.workspace, session_id: run.session_id, run_dir: run.run_dir }) : null;
        })() : null })) };
    const settings = computerSettings(campaigns, readConfig(dataDir), { now, local, repositories: configuredRepositories(dataDir),
      connected: projectConnectionEnabled(dataDir) ? connectedProjects(dataDir) : [],
      accounts: dashboardAccounts(store, readConfig(dataDir), { now, dataDir }), releaseStop: releaseStopState(dataDir), releaseSetups: recordedReleaseSetups(store, dataDir, now) });
    const planning = new Map();
    planningUsage(store, { byProject: planning });
    const projectPlanning = [...planning].map(([key, usage]) => ({ project: projectOf(key)?.id ?? key, usage }));
    return { available: true, observedAt: new Date(now).toISOString(), controller, campaigns, projectPlanning, projectUsage: projectUsage(campaigns), local, localUsage: projectUsage(local, 'project'),
      activity, coordinator, recent, settings, releases, goals, baseHolds: heldBaseReads(dataDir).map((hold) => ({ checkout: basename(hold.repo), base: safeText(hold.base, 80), since: hold.since, runs: hold.runs, unidentified: hold.unidentified })),
      newestEvent: store.get('SELECT MAX(seq) AS seq FROM journal')?.seq ?? 0 };
  } catch { return { available: false, message: "AIWorks can't read its work records right now. What you see may be out of date. Buttons are off until it can read them again.", campaigns: [], projectUsage: [], local: [], localUsage: [], activity: [] }; }
  finally { store?.close(); }
}

// Start work: Plan only (OWNER_WORKSPACE §4.5, slice S9; build slice UI10). The page sends the parts and this module
// writes the coordinator message, so every Plan only request has the same structure and the same read-only limits. It
// goes through the owner-message path above: it stores one message and nothing else. It never registers, starts or
// changes work and never touches a project's files. "Plan and do" waits for the admission API (#8) and slice S10.
export const PLAN_GOAL_LIMIT = 2000;
export const PLAN_SOURCES = Object.freeze({ description: 'Just my description', issue: 'A GitHub issue', pull: 'A GitHub pull request' });
const PLAN_AND_DO_OFF = 'Plan and do is not built yet. Today, work starts when an authorized private plan is registered on this computer.';

/** The coordinator message for a checked Plan only request: project, where it starts from, the goal and the limits. */
export function planRequestText({ project, goal, from, number }) {
  const source = from === 'issue' ? `GitHub issue #${number} (https://github.com/${project}/issues/${number})`
    : from === 'pull' ? `GitHub pull request #${number} (https://github.com/${project}/pull/${number})` : 'my description below';
  return [
    'Start work: Plan only, sent from the dashboard.',
    `Project: ${project}`,
    `Start from: ${source}`,
    'Goal (what should be true when this is finished):',
    goal,
    '',
    'Reply with a proposed plan: how success is checked, the main steps in order with the result of each, and any earlier or overlapping work in this project.',
    'This is Plan only. Change no file, register or start no work, and open, edit or comment on no issue or pull request.',
  ].join('\n');
}

/** Checks a Plan only request against the projects this computer knows; returns the parts with the project as known. */
function planRequest(store, dataDir, plan) {
  const invalid = (message) => fail(400, message);
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || Object.keys(plan).some((key) => !['mode', 'project', 'goal', 'from', 'number'].includes(key))) {
    throw invalid('Invalid plan request.');
  }
  if (plan.mode === 'plan-and-do') throw fail(409, PLAN_AND_DO_OFF);
  if (plan.mode !== 'plan-only') throw invalid('Invalid plan request.');
  const known = [...configuredRepositories(dataDir), ...store.all('SELECT id FROM campaigns').map(({ id }) => store.campaign(id).declaration.target.repository)].filter((name) => typeof name === 'string');
  const project = typeof plan.project === 'string' ? known.find((name) => name.toLowerCase() === plan.project.toLowerCase()) : undefined;
  if (!project) throw invalid('That project is not known on this computer.');
  const goal = typeof plan.goal === 'string' ? plan.goal.trim() : '';
  if (!goal || goal.length > PLAN_GOAL_LIMIT) throw invalid(`Describe the goal in 1 to ${PLAN_GOAL_LIMIT.toLocaleString('en-US')} characters.`);
  if (safeText(goal, PLAN_GOAL_LIMIT) !== goal) throw invalid('The goal looks like it contains a secret. Remove it and send again.');
  if (!Object.hasOwn(PLAN_SOURCES, plan.from)) throw invalid('Choose where the work starts from.');
  if (plan.from === 'description' ? plan.number !== undefined : !(Number.isSafeInteger(plan.number) && plan.number > 0)) {
    throw invalid(plan.from === 'description' ? 'Invalid plan request.' : `Give the ${plan.from === 'issue' ? 'issue' : 'pull request'} number.`);
  }
  return { project, goal, from: plan.from, number: plan.number };
}

/**
 * Owner message to the coordinator. Returns the durable receipt; exact retries are acknowledged, not duplicated.
 * `input` is { requestId, text, threadId? } for a free message, threadId naming the chat it continues, or
 * { requestId, plan } for Start work: Plan only (slice S9), which always starts a chat.
 */
export function postMessage(dataDir, input, now = Date.now()) {
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : null;
  const isPlan = keys?.includes('plan') && !keys.includes('text');
  if (!keys || keys.some((key) => !(isPlan ? ['requestId', 'plan'] : ['requestId', 'text', 'threadId']).includes(key)) ||
      (!isPlan && (typeof input.text !== 'string' || safeText(input.text, 4000) !== input.text))) {
    throw fail(400, 'Invalid message. Up to 4,000 characters, no secrets.');
  }
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const store = new Store(join(dataDir, 'supervisor.db'));
  try {
    const plan = isPlan ? planRequest(store, dataDir, input.plan) : null;
    const text = plan ? planRequestText(plan) : input.text;
    return postOwnerMessage(store, { text, repository: plan?.project ?? null, requestId: input.requestId, threadId: plan ? null : input.threadId ?? null,
      source: isPlan ? 'owner (Start work: Plan only)' : 'owner (dashboard)' }, now);
  } catch (error) {
    if (error.code === 'INVALID_MESSAGE') throw fail(400, error.message);
    if (error.code === 'CONFLICT') throw fail(409, error.message);
    throw error;
  } finally { store.close(); }
}

/**
 * AW-005 for a Resume (UI19, LOCAL_OPERATION.md section 4.3): the code this dashboard runs must be an ancestor of the
 * trusted main, origin/main or, with config.json `selfHosting.trustedMain` "local", the trusted tip of the main ledger.
 * Read-only: it never fetches. Throws the owner's refusal, with the machine's reason as its detail.
 */
function resumeAllowed(dataDir, store, provenanceRoot) {
  const notMerged = revisionNotMerged({ root: provenanceRoot, trust: runtimeTrust(readConfig(dataDir), store) });
  if (notMerged) throw fail(409, COMMANDS.resumeRefused, `Resume refused: ${notMerged}`);
}

// provenanceRoot: the checkout whose origin/main a Resume is checked against (AW-005). The dashboard's own entry point never
// passes it, so it is always this dashboard's own checkout; only the tests point a server or a call at another repository.
export function applyCommand(dataDir, input, now = Date.now(), { provenanceRoot = CODE_ROOT } = {}) {
  // Stop all releases is no campaign's command: it reaches RELEASE-STOP only.
  if (input?.action === 'release-stop') return stopAllReleases(dataDir, input, now);
  const allowed = ['campaignId', 'action', 'taskId', 'taskVersion', 'version', 'authorizationVersion', 'scopeDigest', 'requestId', 'text', 'role'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key)) ||
      !identifier.test(input.campaignId ?? '') || !['pause', 'resume', 'recheck', 'cancel', 'instruct'].includes(input.action) ||
      !/^[0-9a-f-]{36}$/i.test(input.requestId ?? '') || !Number.isSafeInteger(input.version) || input.version < 1 ||
      !Number.isSafeInteger(input.authorizationVersion) || !/^[a-f0-9]{64}$/.test(input.scopeDigest ?? '') ||
      input.taskId !== undefined && (!identifier.test(input.taskId) || !['recheck', 'instruct'].includes(input.action) || !Number.isSafeInteger(input.taskVersion)) ||
      input.action === 'instruct' && (!input.taskId || !['implement', 'verify'].includes(input.role) || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.text)) ||
      input.action !== 'instruct' && (input.text !== undefined || input.role !== undefined)) {
    throw fail(400, 'Invalid dashboard command.');
  }
  // The same credential filter as before, refused with its own reason so the owner knows what to change (aiworks#61).
  if (input.action === 'instruct' && safeText(input.text, 2000) !== input.text) {
    throw Object.assign(fail(400, INSTRUCTION_LOOKS_SENSITIVE), { code: 'INSTRUCTION_LOOKS_SENSITIVE' });
  }
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const store = new Store(join(dataDir, 'supervisor.db'));
  try {
    // Private Resume uses the registered declaration; executable code must still be merged.
    const before = input.action === 'resume' ? store.campaign(input.campaignId) : null;
    if (before?.control === 'paused') resumeAllowed(dataDir, store, provenanceRoot);
    return store.tx(() => {
      const id = input.campaignId;
      const c = store.campaign(id);
      if (!c) throw fail(404, COMMANDS.notFound);
      const payload = { campaignId: id, action: input.action, taskId: input.taskId ?? null, taskVersion: input.taskVersion ?? null,
        version: input.version, authorizationVersion: input.authorizationVersion, scopeDigest: input.scopeDigest,
        ...(input.action === 'instruct' ? { text: input.text, role: input.role } : {}) };
      const dedup = `dashboard:${input.requestId}`;
      const previous = store.get('SELECT payload FROM events WHERE dedup_key = ?', dedup);
      if (previous) {
        if (JSON.stringify(previous.payload) !== JSON.stringify(payload)) throw fail(409, 'That command identifier was already used for a different request.');
        return { accepted: true, duplicate: true, action: input.action };
      }
      if (c.version !== input.version || c.authorization_version !== input.authorizationVersion || c.scope_digest !== input.scopeDigest) {
        throw fail(409, 'Work changed since this view was loaded. Refresh and try again.');
      }
      if (!['registered', 'paused'].includes(c.control)) throw fail(409, COMMANDS.closed);
      if (input.taskId) {
        const task = store.task(id, input.taskId);
        if (!task || task.version !== input.taskVersion || task.state === 'done') throw fail(409, COMMANDS.stepChanged);
        if (input.action === 'instruct' && task.state === 'verified') throw fail(409, COMMANDS.noNextRun);
      }
      if (input.action === 'resume') {
        if (c.control !== 'paused') throw fail(409, COMMANDS.notPaused);
        if (c.version !== before?.version) throw fail(409, 'Work changed since this view was loaded. Refresh and try again.');
        campaignStart(store, c.declaration, now);
      } else if (input.action === 'instruct') {
        if (pendingInstructions(store, c, input.taskId).length >= 5) throw fail(409, 'This task already has five queued instructions. Wait for its next worker.');
        store.addEvent(id, 'agent-instruction', { taskId: input.taskId, role: input.role, text: input.text,
          authorizationVersion: c.authorization_version, scopeDigest: c.scope_digest }, `instruction:${input.requestId}`, now);
      } else if (input.action === 'pause') campaignPause(store, id, 'Owner command from local dashboard', now);
      else if (input.action === 'cancel') campaignCancel(store, id, 'Owner command from local dashboard', now);
      else campaignRecheck(store, id, { task: input.taskId ?? null, note: 'Owner recheck from local dashboard' }, now);
      store.addEvent(id, 'dashboard-command', payload, dedup, now);
      store.journal(id, 'dashboard-command', { action: input.action, task: input.taskId ?? null, requestId: input.requestId }, now);
      return { accepted: true, duplicate: false, action: input.action };
    });
  } finally { store.close(); }
}

const PAUSE_SCOPES = ['all', 'project', 'goal'];
const SCOPE_REASON = { all: 'Owner paused all work from the local dashboard', project: 'Owner paused this project from the local dashboard',
  goal: 'Owner paused this goal from the local dashboard' };

/**
 * Pause or resume all work, one project's or one goal (OWNER_UI_V2 WP1), through the same version-bound control as a
 * single goal's Pause and Resume. `input` is { requestId, action: 'pause' | 'resume', scope: 'all' | 'project' | 'goal',
 * project?, campaignId?, goals: [{ campaignId, version, authorizationVersion, scopeDigest }] }. `goals` must be exactly
 * the goals the scope covers now, each at the version the page showed: a pause binds every running goal of the scope; a
 * resume only the goals that this very scope paused (for a goal: that goal), so it never resumes work paused for
 * another reason. Anything else changed refuses the whole request with nothing written. Resume first passes the AW-005
 * check against the trusted main. Runs already started finish and are recorded; nothing new is dispatched.
 */
export function applyScopedControl(dataDir, input, now = Date.now(), { provenanceRoot = CODE_ROOT } = {}) {
  const goalKeys = ['campaignId', 'version', 'authorizationVersion', 'scopeDigest'];
  const validGoal = (goal) => goal && typeof goal === 'object' && !Array.isArray(goal) && Object.keys(goal).every((key) => goalKeys.includes(key)) &&
    identifier.test(goal.campaignId ?? '') && Number.isSafeInteger(goal.version) && goal.version >= 1 && Number.isSafeInteger(goal.authorizationVersion) &&
    /^[a-f0-9]{64}$/.test(goal.scopeDigest ?? '');
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((key) => !['requestId', 'action', 'scope', 'project', 'campaignId', 'goals'].includes(key)) ||
      !/^[0-9a-f-]{36}$/i.test(input.requestId ?? '') || !['pause', 'resume'].includes(input.action) || !PAUSE_SCOPES.includes(input.scope) ||
      (input.scope === 'project') !== PROJECT.test(input.project ?? '') ||
      (input.scope === 'goal') !== identifier.test(input.campaignId ?? '') ||
      !Array.isArray(input.goals) || input.goals.length > 200 || !input.goals.every(validGoal) ||
      new Set(input.goals.map((goal) => goal.campaignId)).size !== input.goals.length) {
    throw fail(400, 'Invalid dashboard command.');
  }
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const scope = input.scope === 'all' ? { kind: 'all' } : input.scope === 'project' ? { kind: 'project', project: input.project } : { kind: 'goal' };
  const store = new Store(join(dataDir, 'supervisor.db'));
  try {
    const payload = { action: input.action, scope, campaignId: input.campaignId ?? null,
      goals: [...input.goals].sort((a, b) => a.campaignId.localeCompare(b.campaignId)).map((goal) => goalKeys.map((key) => goal[key])) };
    const dedup = `dashboard:${input.requestId}`;
    const replay = () => {
      const previous = store.get('SELECT payload FROM events WHERE dedup_key = ?', dedup);
      if (!previous) return null;
      if (JSON.stringify(previous.payload) !== JSON.stringify(payload)) throw fail(409, 'That command identifier was already used for a different request.');
      return { accepted: true, duplicate: true, action: input.action, scope: input.scope, goals: input.goals.length };
    };
    const earlier = replay();
    if (earlier) return earlier;
    // AW-005 before anything is written: a resume from code the trusted main does not contain changes nothing.
    if (input.action === 'resume') resumeAllowed(dataDir, store, provenanceRoot);
    return store.tx(() => {
      const again = replay();
      if (again) return again;
      const goals = goalControls(store).filter((goal) => input.scope === 'goal' ? goal.id === input.campaignId
        : input.scope === 'all' || sameProject(goal.project, input.project));
      const summary = pauseSummary(goals, scope);
      const expected = input.action === 'pause' ? summary.pause : summary.resume;
      const bound = new Map(input.goals.map((goal) => [goal.campaignId, goal]));
      if (!expected.length) throw fail(409, input.action === 'pause' ? COMMANDS.nothingToPause : COMMANDS.nothingToResume);
      if (expected.length !== bound.size || expected.some((goal) => goalKeys.some((key) => bound.get(goal.campaignId)?.[key] !== goal[key]))) {
        throw fail(409, 'Work changed since this view was loaded. Refresh and try again.');
      }
      for (const goal of expected) {
        if (input.action === 'pause') campaignPause(store, goal.campaignId, SCOPE_REASON[scope.kind], now, { scope });
        else campaignStart(store, store.campaign(goal.campaignId).declaration, now);
      }
      // One receipt for the request, kept with the first goal it covers, and an audit line on each goal.
      store.addEvent(expected[0].campaignId, 'dashboard-command', payload, dedup, now);
      for (const goal of expected) store.journal(goal.campaignId, 'dashboard-command', { action: input.action, scope: scope.kind, requestId: input.requestId }, now);
      return { accepted: true, duplicate: false, action: input.action, scope: input.scope, goals: expected.length };
    });
  } finally { store.close(); }
}

const SNOOZE = { '1h': 3_600_000, '4h': 4 * 3_600_000, '1d': 86_400_000 };
const DECISION_KEYS = ['requestId', 'campaignId', 'taskId', 'taskVersion', 'version', 'authorizationVersion', 'scopeDigest', 'decision', 'option', 'parts', 'text', 'snooze'];

/** A request's answers to parts of a decision (aiworks-work #2): `{ partId: optionId }`, at least one, or undefined when absent. */
const partsInput = (value) => value === undefined ? undefined
  : value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length >= 1 && Object.keys(value).length <= MAX_PARTS &&
    Object.entries(value).every(([part, option]) => /^[a-z][a-z0-9-]{0,31}$/.test(part) && /^[a-z][a-z0-9-]{0,31}$/.test(option ?? '')) ? value : null;

/**
 * Answer, snooze or "this did not need me" on one decision (OWNER_UI_V2 WP2; `action` comes from the address). The
 * request binds the goal's version, authorization and scope, the step's version and the decision's id, so a stale,
 * wrong-step or replayed request changes nothing. An answer is recorded once per decision: the controller then clears
 * exactly that stop and gives the step's next worker the answer as guidance under the same packet, so it can never widen
 * the work, clear another blocker or start a second run. A wider change goes through a new plan approval. Snooze and
 * "did not need me" are feedback only: the step stays stopped until it is answered.
 */
export function applyDecision(dataDir, action, input, now = Date.now()) {
  if (!['answer', 'snooze', 'not-needed'].includes(action) || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((key) => !DECISION_KEYS.includes(key)) || !/^[0-9a-f-]{36}$/i.test(input.requestId ?? '') ||
      !identifier.test(input.campaignId ?? '') || !identifier.test(input.taskId ?? '') || !Number.isSafeInteger(input.taskVersion) ||
      !Number.isSafeInteger(input.version) || input.version < 1 || !Number.isSafeInteger(input.authorizationVersion) ||
      !/^[a-f0-9]{64}$/.test(input.scopeDigest ?? '') || !/^[a-f0-9]{32}$/.test(input.decision ?? '') ||
      input.option !== undefined && (action !== 'answer' || !/^[a-z][a-z0-9-]{0,31}$/.test(input.option)) ||
      input.parts !== undefined && (action !== 'answer' || input.option !== undefined || partsInput(input.parts) === null) ||
      input.text !== undefined && (action === 'snooze' || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.text)) ||
      (input.snooze !== undefined) !== (action === 'snooze') || action === 'snooze' && !Object.hasOwn(SNOOZE, input.snooze) ||
      action === 'answer' && input.option === undefined && input.parts === undefined && input.text === undefined) {
    throw fail(400, 'Invalid dashboard command.');
  }
  if (input.text !== undefined && safeText(input.text, 2000) !== input.text) {
    throw Object.assign(fail(400, INSTRUCTION_LOOKS_SENSITIVE), { code: 'INSTRUCTION_LOOKS_SENSITIVE' });
  }
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const store = new Store(join(dataDir, 'supervisor.db'));
  try {
    return store.tx(() => {
      const id = input.campaignId;
      const payload = { taskId: input.taskId, decision: input.decision, action, taskVersion: input.taskVersion, version: input.version,
        authorizationVersion: input.authorizationVersion, scopeDigest: input.scopeDigest, option: input.option ?? null, ...(input.parts ? { parts: input.parts } : {}),
        // The receipt binds the owner's words by digest: they are kept once, in the decision's own event.
        text: input.text === undefined ? null : createHash('sha256').update(input.text, 'utf8').digest('hex'), snooze: input.snooze ?? null };
      const dedup = `dashboard:${input.requestId}`;
      const previous = store.get('SELECT campaign_id, payload FROM events WHERE dedup_key = ?', dedup);
      if (previous) {
        if (previous.campaign_id !== id || JSON.stringify(previous.payload) !== JSON.stringify(payload)) throw fail(409, 'That command identifier was already used for a different request.');
        return { accepted: true, duplicate: true, action };
      }
      const c = store.campaign(id);
      if (!c) throw fail(404, COMMANDS.notFound);
      if (c.version !== input.version || c.authorization_version !== input.authorizationVersion || c.scope_digest !== input.scopeDigest) {
        throw fail(409, 'Work changed since this view was loaded. Refresh and try again.');
      }
      if (!['registered', 'paused'].includes(c.control)) throw fail(409, COMMANDS.closed);
      const task = store.task(id, input.taskId);
      if (!task || task.version !== input.taskVersion || !isDecision(task) || decisionId(id, task.task_id, task.blocked) !== input.decision) {
        throw fail(409, COMMANDS.decision.stale);
      }
      const answered = `decision-answer:${id}:${input.decision}`;
      if (store.get('SELECT 1 FROM events WHERE dedup_key = ?', answered)) throw fail(409, COMMANDS.decision.answered);
      const event = { taskId: input.taskId, decision: input.decision, requestId: input.requestId };
      if (action === 'answer') {
        const d = structuredDecision({ decision: task.blocked.decision });
        if (input.option !== undefined && !d?.options.some((o) => o.id === input.option)) throw fail(400, COMMANDS.decision.notOption);
        // Parts are answered one by one: any of them now, the rest left open (aiworks-work #2).
        if (input.parts !== undefined && (!d?.parts || Object.entries(input.parts).some(([part, option]) => !d.parts.find((p) => p.id === part)?.options.some((o) => o.id === option)))) {
          throw fail(400, COMMANDS.decision.notOption);
        }
        store.addEvent(id, 'decision-answer', { ...event, option: input.option ?? null, ...(input.parts ? { parts: input.parts } : {}), text: input.text ?? null,
          authorizationVersion: c.authorization_version, scopeDigest: c.scope_digest }, answered, now);
      } else if (action === 'snooze') {
        store.addEvent(id, 'decision-snooze', { ...event, until: now + SNOOZE[input.snooze] }, null, now);
      } else {
        if (!store.addEvent(id, 'decision-not-needed', { ...event, text: input.text ?? null }, `decision-not-needed:${id}:${input.decision}`, now)) {
          throw fail(409, COMMANDS.decision.noted);
        }
      }
      store.addEvent(id, 'dashboard-command', payload, dedup, now);
      store.journal(id, 'dashboard-command', { action: `decision-${action}`, task: input.taskId, requestId: input.requestId }, now);
      return { accepted: true, duplicate: false, action, ...(action === 'snooze' ? { until: now + SNOOZE[input.snooze] } : {}) };
    });
  } finally { store.close(); }
}

const CHANGE_KEYS = ['requestId', 'campaignId', 'taskId', 'taskVersion', 'version', 'authorizationVersion', 'scopeDigest', 'decision', 'answer', 'option', 'parts', 'text'];
const CHANGE_REFUSED = { unanswered: [409, 'changeStale'], stale: [409, 'changeStale'], 'not-recorded': [409, 'notRecorded'], 'not-option': [400, 'notOption'], same: [409, 'sameAnswer'] };

/**
 * Change a recorded answer to a decision (docs/design/HOME_V2.md 2.1), from the owner's checked dashboard session. The
 * request binds the goal's version, authorization and scope, the step's version, the decision and the exact answer the
 * owner saw (its journal record), so a stale view, a second change of the same answer or a replay records nothing.
 * The earlier answer and its provenance stay in the journal; the change is a new record beside them.
 * - While the step is still being made, its later runs get the new answer in place of the earlier one, under the same
 *   authority and scope (decisions.mjs changeGuidance). Its committed work, runs and checks are left as they are.
 * - A step that already used the answer (checked, merged, finished or ended) is never reopened or rewritten: one
 *   follow-up item records the new answer for new, bounded work, and the new answer waits for the step only in case it
 *   is reopened. A step where a run already worked under an earlier answer gets the same follow-up beside the new
 *   guidance, since its only later run may be a check that passes that work; nothing is undone or done again.
 * A change never clears a stop, starts a run, raises a limit or widens the packet.
 */
export function applyAnswerChange(dataDir, input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !CHANGE_KEYS.includes(key)) ||
      !/^[0-9a-f-]{36}$/i.test(input.requestId ?? '') || !identifier.test(input.campaignId ?? '') || !identifier.test(input.taskId ?? '') ||
      !Number.isSafeInteger(input.taskVersion) || !Number.isSafeInteger(input.version) || input.version < 1 ||
      !Number.isSafeInteger(input.authorizationVersion) || !/^[a-f0-9]{64}$/.test(input.scopeDigest ?? '') || !/^[a-f0-9]{32}$/.test(input.decision ?? '') ||
      !Number.isSafeInteger(input.answer) || input.answer < 1 ||
      (input.parts === undefined ? !/^[a-z][a-z0-9-]{0,31}$/.test(input.option ?? '') : input.option !== undefined || partsInput(input.parts) === null) ||
      input.text !== undefined && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.text))) {
    throw fail(400, 'Invalid dashboard command.');
  }
  if (input.text !== undefined && safeText(input.text, 2000) !== input.text) {
    throw Object.assign(fail(400, INSTRUCTION_LOOKS_SENSITIVE), { code: 'INSTRUCTION_LOOKS_SENSITIVE' });
  }
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const store = new Store(join(dataDir, 'supervisor.db'));
  try {
    return store.tx(() => {
      const id = input.campaignId, words = input.text ?? null;
      const wordsDigest = words === null ? null : createHash('sha256').update(words, 'utf8').digest('hex');
      const payload = { action: 'change', taskId: input.taskId, decision: input.decision, answer: input.answer, option: input.option, ...(input.parts ? { parts: input.parts } : {}), taskVersion: input.taskVersion,
        version: input.version, authorizationVersion: input.authorizationVersion, scopeDigest: input.scopeDigest, text: wordsDigest };
      const dedup = `dashboard:${input.requestId}`;
      const previous = store.get('SELECT campaign_id, payload FROM events WHERE dedup_key = ?', dedup);
      if (previous) {
        if (previous.campaign_id !== id || JSON.stringify(previous.payload) !== JSON.stringify(payload)) throw fail(409, 'That command identifier was already used for a different request.');
        return { accepted: true, duplicate: true, action: 'change' };
      }
      const c = store.campaign(id);
      if (!c) throw fail(404, COMMANDS.notFound);
      if (c.version !== input.version || c.authorization_version !== input.authorizationVersion || c.scope_digest !== input.scopeDigest) {
        throw fail(409, 'Work changed since this view was loaded. Refresh and try again.');
      }
      if (!['registered', 'paused'].includes(c.control)) throw fail(409, COMMANDS.closed);
      const task = store.task(id, input.taskId);
      if (!task || task.version !== input.taskVersion) throw fail(409, COMMANDS.decision.changeStale);
      const history = store.all("SELECT seq, at, kind, detail FROM journal WHERE campaign_id = ? AND kind IN ('decision-answered', 'decision-changed') AND json_extract(detail, '$.decision') = ? ORDER BY seq",
        id, input.decision).filter((row) => row.detail?.task === task.task_id);
      const current = history.at(-1);
      // A run worked under an earlier answer when one started at or after the decision's first answer, or is still open:
      // a run in flight from the original answer counts even when the answer in force is a later change.
      const ranSince = Boolean(history.length && (store.get('SELECT 1 AS ran FROM operations WHERE campaign_id = ? AND task_id = ? AND created_at >= ? LIMIT 1', id, task.task_id, history[0].at)
        || store.openOperations(id).some((op) => op.task_id === task.task_id)));
      const verdict = answerChange({ task, history, input, ranSince });
      if (verdict.refused) { const [status, key] = CHANGE_REFUSED[verdict.refused]; throw fail(status, COMMANDS.decision[key]); }
      // One change per answer in force: a second change bound to the same answer is stale, even under another request id.
      const d = verdict.decision;
      // A decision with parts: the owner's answers replace those parts' answers; every other part keeps its answer in force.
      const answers = d.parts ? { ...answersOf(current.detail), ...Object.fromEntries(Object.entries(input.parts).map(([part, option]) => [part, { option, by: 'owner', from: input.decision }])) } : null;
      const change = { taskId: task.task_id, decision: input.decision, from: current.seq, option: input.option ?? null, ...(answers ? { parts: input.parts } : {}), text: words, requestId: input.requestId,
        authorizationVersion: c.authorization_version, scopeDigest: c.scope_digest };
      if (!store.addEvent(id, 'decision-change', change, `decision-change:${id}:${input.decision}:${current.seq}`, now)) throw fail(409, COMMANDS.decision.changeStale);
      const pointLabel = (part, key) => (part ? d.parts.find((p) => p.id === part) : d)?.options.find((o) => o.id === key)?.label ?? key ?? 'open';
      const label = (key) => pointLabel(null, key);
      const was = answersOf(current.detail);
      const summary = answers ? Object.entries(input.parts).map(([part, option]) => `"${d.parts.find((p) => p.id === part).question}" from "${pointLabel(part, was[part]?.option)}" to "${pointLabel(part, option)}"`).join('; ')
        : `"${d.question}" from "${label(current.detail.option)}" to "${label(input.option)}"`;
      // Written for a step that already used the answer too: it starts nothing, and a step reopened later (requested
      // changes, an integration repair) follows the owner's latest answer, under the same authority and scope.
      store.addEvent(id, 'agent-instruction', { taskId: task.task_id, role: 'implement',
        text: changeGuidance(d, { from: current.detail.option ?? null, option: input.option, answers, text: words, decision: input.decision, requestId: input.requestId }),
        authorizationVersion: c.authorization_version, scopeDigest: c.scope_digest,
        provenance: { by: 'owner', via: 'dashboard', decision: input.decision, requestId: input.requestId, wordsDigest, replaces: current.seq } },
      changeKey(id, input.decision, input.requestId), now);
      let item = null;
      if (verdict.outcome === 'follow-up' || verdict.followUp) {
        const used = verdict.outcome === 'follow-up';
        item = followUp(store, { campaignId: id, taskId: task.task_id, key: `answer-${input.decision.slice(0, 8)}-${current.seq}`, now,
          title: `Apply a changed answer in ${task.task_id}`.slice(0, 256),
          body: [`The owner changed the answer to ${summary}.`,
            used ? 'The step had already used the earlier answer. Its runs, checks and results are kept as they are; nothing was reopened, rewritten or done again.'
              : 'A run of the step already worked under the earlier answer, and its only later run may be a check that passes that work. What it did is kept; nothing was undone or done again.',
            'Check the step\'s result against the new answer, and plan new, bounded work under the existing authority if it still needs a change.'].join('\n'),
          fallback: 'The owner changed a recorded answer after work had used it. The earlier work is kept as it is; nothing was undone or done again. The question and both answers are in the step\'s records.' });
      }
      store.journal(id, 'decision-changed', { task: task.task_id, decision: input.decision, from: current.seq, previous: current.detail.option ?? null, option: input.option ?? null,
        by: 'owner', requestId: input.requestId, wordsDigest, outcome: verdict.outcome, item: item?.number ?? null,
        question: d.question, ...(answers ? { parts: d.parts, answers } : { options: d.options }), ...(d.suggestion ? { suggestion: d.suggestion } : {}) }, now);
      store.addEvent(id, 'dashboard-command', payload, dedup, now);
      store.journal(id, 'dashboard-command', { action: 'decision-change', task: task.task_id, requestId: input.requestId }, now);
      return { accepted: true, duplicate: false, action: 'change', outcome: verdict.outcome === 'follow-up' ? 'follow-up' : verdict.followUp ? 'changed-later' : 'changed' };
    });
  } finally { store.close(); }
}

const RESULT_KEYS = ['requestId', 'campaignId', 'taskId', 'taskVersion', 'version', 'authorizationVersion', 'scopeDigest', 'verifiedSha', 'reportDigest', 'text', 'criterion'];

/**
 * Accept a result or request changes to it (OWNER_UI_V2 WP4; `action` comes from the address). The request binds the
 * goal's version, authorization and scope, the step's version, its verified head and the digest of the report that head
 * was checked with, so a changed, unverified, stale or replayed request changes nothing.
 *
 * Accept records the owner's acceptance of exactly that head: it never merges, pushes or reads GitHub. A GitHub result
 * merges only through the supervisor's merge gate, in a repository the owner opted in, or under the project's own gate;
 * a result with a failed criterion or a blocking finding is not accepted. A local result is accepted by Apply.
 *
 * Request changes records the owner's words once per verified head. The controller then reopens the finished step as a
 * bounded repair round on its own branch (Controller.requestedChanges): earlier runs and checks stay, the merge gate
 * holds that head meanwhile, and only a fresh independent verification of the new head is published.
 */
export function applyResultReview(dataDir, action, input, now = Date.now(), { config = readConfig(dataDir) } = {}) {
  const changes = action === 'request-changes';
  if (!['accept', 'request-changes'].includes(action) || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((key) => !RESULT_KEYS.includes(key)) || !/^[0-9a-f-]{36}$/i.test(input.requestId ?? '') ||
      !identifier.test(input.campaignId ?? '') || !identifier.test(input.taskId ?? '') || !Number.isSafeInteger(input.taskVersion) ||
      !Number.isSafeInteger(input.version) || input.version < 1 || !Number.isSafeInteger(input.authorizationVersion) ||
      !/^[a-f0-9]{64}$/.test(input.scopeDigest ?? '') || !/^[0-9a-f]{40}$/.test(input.verifiedSha ?? '') || !/^[0-9a-f]{64}$/.test(input.reportDigest ?? '') ||
      (input.text !== undefined) !== changes || changes && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > MAX_FEEDBACK ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.text)) ||
      input.criterion !== undefined && (!changes || !Number.isSafeInteger(input.criterion) || input.criterion < 1 || input.criterion > 16)) {
    throw fail(400, 'Invalid dashboard command.');
  }
  if (changes && safeText(input.text, MAX_FEEDBACK) !== input.text) {
    throw Object.assign(fail(400, INSTRUCTION_LOOKS_SENSITIVE), { code: 'INSTRUCTION_LOOKS_SENSITIVE' });
  }
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const store = new Store(join(dataDir, 'supervisor.db'));
  try {
    return store.tx(() => {
      const id = input.campaignId, sha = input.verifiedSha;
      const payload = { taskId: input.taskId, action, taskVersion: input.taskVersion, version: input.version, authorizationVersion: input.authorizationVersion,
        scopeDigest: input.scopeDigest, verifiedSha: sha, reportDigest: input.reportDigest, criterion: input.criterion ?? null,
        // The receipt binds the owner's words by digest: they are kept once, in the request's own event.
        text: input.text === undefined ? null : createHash('sha256').update(input.text, 'utf8').digest('hex') };
      const dedup = `dashboard:${input.requestId}`;
      const previous = store.get('SELECT campaign_id, payload FROM events WHERE dedup_key = ?', dedup);
      if (previous) {
        if (previous.campaign_id !== id || JSON.stringify(previous.payload) !== JSON.stringify(payload)) throw fail(409, 'That command identifier was already used for a different request.');
        return { accepted: true, duplicate: true, action };
      }
      const c = store.campaign(id);
      if (!c) throw fail(404, COMMANDS.notFound);
      if (c.version !== input.version || c.authorization_version !== input.authorizationVersion || c.scope_digest !== input.scopeDigest) {
        throw fail(409, 'Work changed since this view was loaded. Refresh and try again.');
      }
      if (!['registered', 'finished'].includes(c.control)) throw fail(409, COMMANDS.result.closed);
      const task = store.task(id, input.taskId);
      const spec = c.declaration.tasks.find((item) => item.id === input.taskId);
      if (!task || task.version !== input.taskVersion) throw fail(409, COMMANDS.result.changed);
      const review = resultReview(store, c, task, spec, config);
      // Exactly the head that passed the independent check, with the report it was checked with: never a newer or older one.
      if (!review || review.verifiedSha !== sha || review.reportDigest !== input.reportDigest || !['ready', 'accepted', 'changes-requested', 'merged'].includes(review.state)) {
        throw fail(409, COMMANDS.result.changed);
      }
      if (review.state === 'changes-requested') throw fail(409, COMMANDS.result.requested);
      if (review.state === 'merged') throw fail(409, COMMANDS.result.merged);
      if (changes) {
        if (!review.commit) throw fail(409, COMMANDS.result.reportOnly);
        if (review.roundsLeft === 0) throw fail(409, COMMANDS.result.noRounds);
        if (!store.addEvent(id, 'result-changes', { taskId: task.task_id, verifiedSha: sha, reportDigest: input.reportDigest, criterion: input.criterion ?? null,
          text: input.text, authorizationVersion: c.authorization_version, scopeDigest: c.scope_digest, requestId: input.requestId },
        `result-changes:${id}:${task.task_id}:${sha}`, now)) throw fail(409, COMMANDS.result.requested);
      } else {
        if (review.local) throw fail(409, COMMANDS.result.applyLocal);
        if (review.state === 'accepted') throw fail(409, COMMANDS.result.alreadyAccepted);
        if (review.unresolved.failed || review.unresolved.blocking) throw fail(409, COMMANDS.result.unresolved);
        // A record only, handled here: the controller has nothing to do for it, and the merge gate keeps its own conditions
        // (in owner acceptance mode, AW-015, this record of exactly the head and report). The same head checked again with
        // another report is accepted under its own key.
        const record = { taskId: task.task_id, verifiedSha: sha, reportDigest: input.reportDigest, requestId: input.requestId };
        let key = `result-accepted:${id}:${task.task_id}:${sha}`;
        if (!store.addEvent(id, 'result-accepted', record, key, now)) {
          key = `${key}:${input.reportDigest}`;
          if (!store.addEvent(id, 'result-accepted', record, key, now)) throw fail(409, COMMANDS.result.alreadyAccepted);
        }
        store.run('UPDATE events SET processed_at = ? WHERE dedup_key = ?', now, key);
        store.journal(id, 'result-accepted', { task: task.task_id, sha, reportDigest: input.reportDigest }, now);
      }
      store.addEvent(id, 'dashboard-command', payload, dedup, now);
      store.journal(id, 'dashboard-command', { action: `result-${action}`, task: input.taskId, requestId: input.requestId }, now);
      return { accepted: true, duplicate: false, action, mergeGate: review.mergeGate };
    });
  } finally { store.close(); }
}

const PREVIEW_KEYS = ['campaignId', 'taskId', 'taskVersion', 'version', 'authorizationVersion', 'scopeDigest', 'verifiedSha', 'reportDigest'];

/**
 * The checked version a preview request binds (OWNER_UI_V2 WP7): the same goal, step, verified head and report as Review's
 * accept, and nothing else: no command, path or address. The review is read again here, so only the exact head of a
 * finished step that passed the independent check with that report is previewed; a changed, unverified, reopened or
 * report-only result is refused. The pages are read from that commit's Git objects in AIWorks's own checkout
 * (preview.mjs); nothing of the project is built or started, and nothing is written. Where the operator declared the
 * project's server preview (config.json `previews.servers`), the answer is instead the plan of that version's own
 * server (preview-server.mjs), which only openResultPreview or captureResultPreview starts, after the caller check.
 */
function checkedPreviewSource(dataDir, input, config) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !PREVIEW_KEYS.includes(key)) ||
      !identifier.test(input.campaignId ?? '') || !identifier.test(input.taskId ?? '') || !Number.isSafeInteger(input.taskVersion) ||
      !Number.isSafeInteger(input.version) || input.version < 1 || !Number.isSafeInteger(input.authorizationVersion) ||
      !/^[a-f0-9]{64}$/.test(input.scopeDigest ?? '') || !/^[0-9a-f]{40}$/.test(input.verifiedSha ?? '') || !/^[0-9a-f]{64}$/.test(input.reportDigest ?? '')) {
    throw fail(400, 'Invalid dashboard command.');
  }
  if (!existsSync(join(dataDir, 'supervisor.db'))) throw fail(503, 'AIWorks can’t read its work records on this computer right now.');
  const store = new Store(join(dataDir, 'supervisor.db'), { readOnly: true });
  let repoPath = null, project = null;
  try {
    const c = store.campaign(input.campaignId);
    if (!c) throw fail(404, COMMANDS.notFound);
    if (c.version !== input.version || c.authorization_version !== input.authorizationVersion || c.scope_digest !== input.scopeDigest) {
      throw fail(409, 'Work changed since this view was loaded. Refresh and try again.');
    }
    const task = store.task(c.id, input.taskId), spec = c.declaration.tasks.find((item) => item.id === input.taskId);
    if (!task || task.version !== input.taskVersion) throw fail(409, COMMANDS.result.changed);
    const review = resultReview(store, c, task, spec, config);
    // Exactly the head that passed the independent check, with the report it was checked with: never a newer or older one.
    if (!review || review.verifiedSha !== input.verifiedSha || review.reportDigest !== input.reportDigest) throw fail(409, COMMANDS.result.changed);
    if (!review.preview.available) throw fail(409, review.preview.reason);
    try { repoPath = isLocalTarget(c.declaration) ? resolveLocalProject(store, c.declaration).checkout.path : resolveCheckout(store, config, c.declaration.target.repository)?.path ?? null; }
    catch { repoPath = null; }
    project = projectOf(c.declaration);
  } finally { store.close(); }
  const git = configuredGitCommand(dataDir), declared = serverPreviewDeclaration(config, project);
  const binding = { campaignId: input.campaignId, taskId: input.taskId, verifiedSha: input.verifiedSha, reportDigest: input.reportDigest,
    ...(declared ? { server: declared } : {}) };
  if (declared?.error) throw fail(409, declared.error);
  try {
    if (declared) return { kind: 'server', git, repoPath, sha: input.verifiedSha, plan: serverPreviewPlan({ git, repoPath, sha: input.verifiedSha, declaration: declared, packageCache: packageCacheOf(config) }), binding };
    return { kind: 'static', git, repoPath, sha: input.verifiedSha, manifest: previewManifest({ git, repoPath, sha: input.verifiedSha }), binding };
  } catch (error) { if (error instanceof PreviewError) throw fail(409, error.message); throw error; }
}

/**
 * Whether an open preview's version is still the checked one: the step's review still names that verified head and
 * report and still offers a preview. A reopened step, one sent back for changes or one checked again at another head is not;
 * nor is a server preview once the operator's declaration of it changed or was removed.
 */
export function previewStillChecked(dataDir, binding, { config = readConfig(dataDir) } = {}) {
  if (!existsSync(join(dataDir, 'supervisor.db'))) return false;
  const store = new Store(join(dataDir, 'supervisor.db'), { readOnly: true });
  try {
    const c = store.campaign(binding.campaignId), task = c && store.task(c.id, binding.taskId);
    const declared = c ? serverPreviewDeclaration(config, projectOf(c.declaration)) : null;
    if (JSON.stringify(declared ?? null) !== JSON.stringify(binding.server ?? null)) return false;
    const spec = c?.declaration.tasks.find((item) => item.id === binding.taskId);
    const review = task ? resultReview(store, c, task, spec, config) : null;
    return Boolean(review && review.verifiedSha === binding.verifiedSha && review.reportDigest === binding.reportDigest && review.preview.available);
  } finally { store.close(); }
}

/**
 * Open a preview of a checked version (OWNER_UI_V2 WP7), bound as checkedPreviewSource checks. The answer names the
 * preview's address, the commit, when it ends, whether it runs the version's own server and whether screenshots can be
 * captured here; never a folder, a port or a command. A server preview starts that version's server (preview-server.mjs)
 * in `servers` only after `ownerCheck()` passed, since a program AIWorks started must not make it start one.
 */
export async function openResultPreview(dataDir, input, sessions, { config = readConfig(dataDir), servers = null, ownerCheck = null } = {}) {
  const { binding, kind, ...source } = checkedPreviewSource(dataDir, input, config);
  let server = null;
  if (kind === 'server') {
    const support = serverPreviewSupport();
    if (!support.available) throw fail(409, support.reason);
    if (!servers || !ownerCheck) throw fail(409, 'This dashboard cannot start a preview server.');
    await ownerCheck();
    server = await startPreviewServer(servers, source);
    // The version may have stopped being the checked one while its server started.
    if (!previewStillChecked(dataDir, binding, { config })) { await server.stop(); throw fail(409, COMMANDS.result.changed); }
  }
  const { token, expiresAt } = sessions.add({ ...source, binding, server });
  const entry = server ? server.entry : source.manifest.entry;
  return { url: `/preview/${token}/${entry.split('/').map(encodeURIComponent).join('/')}`, verifiedSha: input.verifiedSha, expiresAt,
    runtime: kind, capture: captureSupport(config.commands?.chrome) };
}

/** Start the server of a checked version's server preview, with its refusal in the owner's words. */
async function startPreviewServer(servers, source, signal = null) {
  try { return await servers.start({ git: source.git, repoPath: source.repoPath, plan: source.plan, signal }); }
  catch (error) { if (error instanceof PreviewError) throw fail(409, error.message); throw error; }
}

/**
 * Desktop and phone screenshots of a checked version (WP7), bound as checkedPreviewSource checks, in the installation's
 * Chrome under preview-capture.mjs containment. The browser reads only that version's preview files, each request checked
 * again against the review; screenshots taken while the version stopped being the checked one are not answered.
 */
export async function captureResultPreview(dataDir, input, captures, { config = readConfig(dataDir), signal = null, servers = null } = {}) {
  const chrome = config.commands?.chrome, support = captureSupport(chrome);
  if (!support.available) throw fail(409, support.reason);
  const { binding, kind, ...source } = checkedPreviewSource(dataDir, input, config);
  const stillValid = () => previewStillChecked(dataDir, binding, { config });
  // A server preview's capture starts that version's server of its own, and stops it with the capture.
  let server = null;
  if (kind === 'server') {
    const serverSupport = serverPreviewSupport();
    if (!serverSupport.available) throw fail(409, serverSupport.reason);
    if (!servers) throw fail(409, 'This dashboard cannot start a preview server.');
    server = await startPreviewServer(servers, source, signal);
  }
  const sessions = new PreviewSessions({ stillValid }), { token } = sessions.add({ ...source, binding, server });
  let captured, failure = null;
  try { captured = await captures.run({ chrome, page: (path) => sessions.serve(token, path), entry: server ? server.entry : source.manifest.entry, sha: source.sha, signal }); }
  catch (error) { failure = error; }
  // Screenshots are answered only once the server, like the browser, is proved stopped.
  await sessions.close();
  const stopped = server ? await server.stop() : 'stopped';
  if (failure) { if (failure instanceof CaptureError) throw fail(409, failure.message); throw failure; }
  if (stopped !== 'stopped') throw fail(409, 'AIWorks could not prove that the server it started has stopped, so no screenshot is shown.');
  if (!stillValid()) throw fail(409, COMMANDS.result.changed);
  return { verifiedSha: captured.sha, capturedAt: captured.capturedAt,
    shots: captured.shots.map(({ png, ...shot }) => ({ ...shot, image: `data:image/png;base64,${png.toString('base64')}` })) };
}
