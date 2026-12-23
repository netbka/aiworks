// The farm watch (AW-027, owner 2026-12-23): the owner learns within the hour that the farm is not working.
//
// It runs outside the supervisor, as a scheduled task of its own ('AIWorks Watch', scripts/supervisor/install-watch-task.ps1),
// one short check every WATCH_EVERY_MS. The supervisor cannot report its own stop: owner notifications are drained only by
// a running controller under a held lease. The dashboard cannot either: a deploy stops and disables it together with the
// supervisor, which is exactly when a failed deploy leaves the farm stopped. So the check is a third program that no
// deploy touches. It imports no npm package (alerts.mjs and what it imports use Node only), so a runtime whose
// `npm ci` failed half way can still send.
//
// One check reads the store read-only and three files, decides which one condition holds, and sends through the owner's
// alert transport (alerts.mjs configuredTransport, the same one the supervisor uses), under the same switches
// (`ownerIntervention.enabled` and `.deliver`) and the owner's alert rules:
//   stopped             the STOP file is present, or campaigns need a controller and none holds a lease;
//   store-unreadable    the store does not open, so nothing else can be judged (and the supervisor needs the same store);
//   watch-failing       the store opens, but the watch's own check fails: nothing but a STOP file can be judged;
//   rebuild-unfinished  a rebuild left its state file behind, no rebuild is running, and campaigns it paused are still paused;
//   limit               tasks wait now for one AI worker whose runs for them ended on its usage limit, and no run of it
//                       that started after those has succeeded;
//   no-progress         the supervisor runs, campaigns are ready to start, nothing is running, and nothing has started or
//                       finished.
// A condition is an episode: one message when it has lasted its threshold, a reminder every REMINDER_EVERY_MS, and one
// message when it is over, saying how long it lasted. An episode ends on proof only (farmStatus): a check that could not
// judge it, because the store did not open or a condition above it holds, changes nothing. A normal rebuild keeps the farm
// stopped for minutes, far below the threshold, so it sends nothing. What was sent is kept in
// <data>/farm-watch/state.json: the store is never written.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_RULES, alertDecision, configuredTransport, currentAlertRules, outsideMessage, renderAlert } from './alerts.mjs';
import { writeAtomic } from './proc.mjs';
import { Store } from './store.mjs';

/** How often the task runs one check (install-watch-task.ps1 -Minutes). The thresholds below allow for it. */
export const WATCH_EVERY_MS = 10 * 60_000;
/**
 * How long a condition lasts before the owner is told. With a check every 10 minutes the first message leaves at most
 * 40 minutes after a stop and 30 minutes after the first run that ended on the limit: within the first hour of both
 * December 2026 outages (a stop of 90 hours; an exhausted limit of two days, whose first run ended on the limit 24
 * minutes after the last one that succeeded, which is why the limit waits less). No-progress is the general net and
 * waits longer, because a quiet hour and a half is not unusual by itself.
 */
export const ALARM_AFTER_MS = Object.freeze({
  stopped: 30 * 60_000,
  'store-unreadable': 30 * 60_000,
  'watch-failing': 30 * 60_000,
  'rebuild-unfinished': 30 * 60_000,
  limit: 20 * 60_000,
  'no-progress': 90 * 60_000,
});
/** A condition must be seen by this many checks: one check right after the computer starts proves nothing. */
export const CONFIRMATIONS = 2;
/**
 * Two sights count as two only when they are about one check apart. The logon trigger and the 10-minute slot can fall a
 * minute apart, before the supervisor has its first lease: that is one look, not two.
 */
export const CONFIRMATION_GAP_MS = WATCH_EVERY_MS - 2 * 60_000;
/** A reminder while the condition lasts: at most four a day. */
export const REMINDER_EVERY_MS = 6 * 3_600_000;
/**
 * An episode whose condition is no longer found, without proof that it is over (no task waits for the limit any more;
 * nothing is ready to start any more), is closed after this long, in words that claim no recovery.
 */
export const GONE_AFTER_MS = 60 * 60_000;
/**
 * A task whose retry time passed longer ago than this no longer waits for a limit: it waits to be started, and only its
 * next run can say whether the limit is still used up. Without it a task that was paused for weeks after a limit run
 * would be read as a limit that has been used up for weeks.
 */
export const LIMIT_WAIT_GRACE_MS = 30 * 60_000;
/**
 * The same kind of alarm starts at most this many times in 24 hours when the records of the earlier ones are gone (the
 * watch's record was deleted or could not be read, so it started clean). What was sent is counted from watch.log, and
 * only since the last end of such an alarm that the log has: an alarm that was told and ended is a finished outage,
 * never a repeat of the one found now.
 */
export const MAX_STARTS_AFTER_LOSS = 3;
/** An open run older than this no longer counts as "something is running". */
export const STUCK_RUN_MS = 12 * 3_600_000;
/** A message that certainly did not arrive is tried again on the next checks, this many times in all. */
export const MAX_SEND_ATTEMPTS = 5;
/** How the supervisor words a campaign whose next step may start now (controller.mjs settle writes it to next_action). */
export const READY_PREFIX = 'dispatch ';
/** How far back the journal is read for run finishes: about two weeks of a busy farm, read by its key in tens of milliseconds. */
const JOURNAL_TAIL_ROWS = 20_000;
const KEPT_MESSAGES = 40;
const LOG_MAX_BYTES = 256 * 1024;
const LOG_KEPT_LINES = 400;
/** The conditions in the order they are judged: one that holds explains everything below it. */
const KINDS = Object.freeze(['stopped', 'store-unreadable', 'watch-failing', 'rebuild-unfinished', 'limit', 'no-progress']);
const CLASS = Object.freeze({ stopped: 'B5', 'store-unreadable': 'B5', 'watch-failing': 'B5', 'rebuild-unfinished': 'B5', 'no-progress': 'B5', limit: 'B4' });
const DAY_MS = 24 * 3_600_000;
const NOT_ON = 'owner alerts are not switched on in config.json (ownerIntervention.deliver, alerts.transport)';
const switchedOn = (config, sender) => config.ownerIntervention?.enabled === true && config.ownerIntervention?.deliver === true && sender?.live === true;

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const modified = (path) => { try { return Math.round(statSync(path).mtimeMs); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const projectOf = (declaration) => `${declaration?.target?.tenantId}\u0000${declaration?.target?.projectId}`;
const plain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * One line in <data>/farm-watch/watch.log. A scheduled task has no console, so this is where a failed check, an
 * unreadable store and every message's fate are found. The file is bounded: past LOG_MAX_BYTES only its last lines stay.
 * When the folder itself cannot be written, the line goes to <data>/farm-watch.log beside it, so that failure is not lost.
 */
function note(dir, now, line) {
  const write = (path) => {
    let size = 0;
    try { size = statSync(path).size; } catch { /* no log yet */ }
    if (size > LOG_MAX_BYTES) writeFileSync(path, `${readFileSync(path, 'utf8').split('\n').filter(Boolean).slice(-LOG_KEPT_LINES).join('\n')}\n`);
    appendFileSync(path, `${new Date(now).toISOString()} ${String(line).replace(/\s+/g, ' ').slice(0, 500)}\n`);
  };
  try { mkdirSync(dir, { recursive: true }); write(join(dir, 'watch.log')); }
  catch {
    try { write(`${dir}.log`); } catch { /* the log is a convenience: it never fails a check */ }
  }
}
/**
 * The alarms the log says were sent or may have arrived ({ key, kind, at }), as far as they can be repeats of one that
 * is found now. The log outlives the record, so it is what is left to count from when the record is gone
 * (MAX_STARTS_AFTER_LOSS). An end is written down only under a record that still knew its alarm (`…:resolved`, whatever
 * became of that message): the alarms of the kind before it belong to an outage that is over, and are left out.
 */
function loggedStarts(dir) {
  let text;
  try { text = readFileSync(join(dir, 'watch.log'), 'utf8'); } catch { return []; }
  const starts = [], endedAt = new Map();
  for (const line of text.split('\n')) {
    const found = /^(\S+) (farm:([a-z-]+):\d+):(initial|resolved) (.*)$/.exec(line);
    const at = found ? Date.parse(found[1]) : NaN;
    if (!Number.isFinite(at)) continue;
    if (found[4] === 'resolved') endedAt.set(found[3], Math.max(endedAt.get(found[3]) ?? -Infinity, at));
    else if (/^(?:delivered|may have arrived|unknown)(?![\w-])/.test(found[5])) starts.push({ key: `${found[2]}:initial`, kind: found[3], at });
  }
  return starts.filter((entry) => entry.at > (endedAt.get(entry.kind) ?? -Infinity));
}
/** How one message fared, for the log: the state in words, the attempt, and what the transport said. */
function fate(item) {
  const why = item.note ? `: ${item.note}` : '';
  if (item.state === 'pending') {
    return item.attempts ? `not delivered, attempt ${item.attempts} of ${MAX_SEND_ATTEMPTS}${why}. It is tried again at the next check` : `waiting${why}`;
  }
  if (item.state === 'failed') return `not delivered and given up after ${count(item.attempts, 'attempt')}${why}`;
  if (item.state === 'unknown') return `may have arrived${why}`;
  return `${item.state}${why}`;
}
/** A check that failed as a whole (scripts/supervisor/farm-watch.mjs): the reason is kept where the operator can find it. */
export const logFailure = (dataDir, error, now = Date.now()) => note(join(dataDir, 'farm-watch'), now, `the check failed: ${error?.message ?? error}`);

/** A rebuild that left its state file behind (src/supervisor/rebuild.mjs), or null. `running`: its process still holds the lock. */
function unfinishedRebuild(dataDir, processAlive) {
  const path = join(dataDir, 'rebuild', 'state.json');
  const state = readJson(path);
  if (!plain(state)) return null;
  const lock = readJson(join(dirname(dataDir), 'runtime-maintenance.lock'));
  return { id: String(state.id ?? ''), phase: String(state.phase ?? 'unknown'), at: modified(path),
    paused: Array.isArray(state.paused) ? state.paused.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
    running: Number.isSafeInteger(lock?.pid) && processAlive(lock.pid) };
}

/**
 * A failure that is the store's own (it does not open, is locked, damaged or cut short), as against a failure of the
 * watch (a query that does not fit this store, a fault in its code). node:sqlite names SQLite's result code; a statement
 * that is wrong in itself (SQLITE_ERROR, 1) and a wrong use of the interface are the watch's.
 */
const STORE_FAULTS = new Set([3 /* PERM */, 5 /* BUSY */, 6 /* LOCKED */, 7 /* NOMEM */, 8 /* READONLY */, 10 /* IOERR */, 11 /* CORRUPT */,
  13 /* FULL */, 14 /* CANTOPEN */, 15 /* PROTOCOL */, 23 /* AUTH */, 26 /* NOTADB */]);
export const storeFault = (error) => error?.code === 'ERR_SQLITE_ERROR' && STORE_FAULTS.has(Number(error.errcode) & 0xff);

/**
 * What the journal's tail says about usage limits. Every finished run is one row: its worker (`executor`), how it
 * ended (`class`), when, and, from the run's own row in `operations`, which task it was for and when it started.
 * A run that returned a result says that its worker's limit was open when that run started, and no more than that. So
 * the present exhaustion of a worker is its limit runs that ended after the latest start of a run of it that succeeded
 * (`good`). A run that was already in flight when those limit runs ended proves nothing about them: it neither ends
 * the exhaustion nor moves its start (a retry every half hour would otherwise delay the first message, or read as "the
 * limit is back").
 * The exhaustion is also only as long as somebody kept trying the worker. The supervisor tries a worker again when its
 * limit said to (the run's own `retryAt`; without one, when the run ended), with one of the tasks that wait for it. So
 * the worker's limit runs, whatever task they were for, are one stretch while each started no later than
 * LIMIT_WAIT_GRACE_MS after that time. A run that started later begins a new stretch: the campaigns were paused or the
 * farm stood still, nobody tried the worker meanwhile, and nothing says that its limit lasted. This is judged for the
 * worker and never for one task: of several tasks that wait for a worker each is tried hours apart, while the worker
 * is tried every half hour.
 *   ended    worker -> when its runs ended on its limit, all of the tail;
 *   series   worker -> those of them that belong to the present exhaustion: after `good`, in the present stretch;
 *   chains   task -> (worker -> the first of the task's limit runs on that worker that belongs to the present
 *            exhaustion). A run of the task that returned a result ends its waits for every worker, since the task
 *            has gone on; a run that ended in any other way ends the wait for that run's worker only, so a fallback
 *            worker that fails leaves the task waiting for the first one;
 *   good     worker -> the latest start of a run of it that returned a result.
 * The limit of this derivation: a task row does not say which worker it waits for, so that is read from the task's own
 * runs. A task held before its first run (the worker's account was already waiting) names no worker and is not counted;
 * what happened before the tail (JOURNAL_TAIL_ROWS) is not seen; and a worker is judged as one, so where one kind of
 * worker runs under several accounts or models with limits of their own, a result of one hides the limit of another.
 */
function limitRuns(store) {
  const top = store.get('SELECT MAX(seq) AS seq FROM journal').seq ?? 0;
  const ended = new Map(), byTask = new Map(), good = new Map(), stretch = new Map();
  const add = (map, key, at) => { if (!map.has(key)) map.set(key, []); map.get(key).push(at); };
  for (const row of store.all(`SELECT j.at, j.campaign_id AS campaign, json_extract(j.detail, '$.executor') AS worker,
      json_extract(j.detail, '$.class') AS class, o.task_id AS task, o.created_at AS started,
      CASE WHEN json_extract(j.detail, '$.class') = 'quota' AND json_valid(o.outcome) THEN json_extract(o.outcome, '$.retryAt') END AS retry
    FROM journal j LEFT JOIN operations o ON o.id = json_extract(j.detail, '$.op')
    WHERE j.seq > ? AND j.kind = 'operation-finished' ORDER BY j.seq`, top - JOURNAL_TAIL_ROWS)) {
    const worker = row.worker ?? '';
    const task = row.task === null ? null : `${row.campaign}\u0000${row.task}`;
    // Without the run's own row its start is not known: it is taken to have started when it ended.
    const started = row.started ?? row.at;
    if (row.class === 'quota') {
      add(ended, worker, row.at);
      // The worker's present stretch: `from` its first limit run, `until` the latest time one of them said to try again.
      const until = Math.max(row.at, Number.isFinite(row.retry) ? row.retry : row.at);
      const tried = stretch.get(worker);
      if (tried && started <= tried.until + LIMIT_WAIT_GRACE_MS) tried.until = Math.max(tried.until, until);
      else stretch.set(worker, { from: row.at, until });
      if (task) { if (!byTask.has(task)) byTask.set(task, new Map()); add(byTask.get(task), worker, row.at); }
      continue;
    }
    if (task && row.class === 'result') byTask.delete(task);
    else if (task) byTask.get(task)?.delete(worker);
    if (row.class === 'result') good.set(worker, Math.max(good.get(worker) ?? -Infinity, started));
  }
  const present = (worker, times) => times.filter((at) => at > (good.get(worker) ?? -Infinity) && at >= (stretch.get(worker)?.from ?? -Infinity));
  const series = new Map(), chains = new Map();
  for (const [worker, times] of ended) { const left = present(worker, times); if (left.length) series.set(worker, left); }
  for (const [task, workers] of byTask) {
    const chain = new Map();
    for (const [worker, times] of workers) { const left = present(worker, times); if (left.length) chain.set(worker, left[0]); }
    if (chain.size) chains.set(task, chain);
  }
  return { ended, series, chains, good };
}

/**
 * Every question the check asks the store. All of them are asked on every check, also the ones a condition further up
 * would make needless: an answer then means that the whole of the watch's own check works, and a failure anywhere in
 * it is found at once and not only when the farm is otherwise quiet.
 *   waiting    the campaigns that need a supervisor;
 *   live       how many leases are live; lastLease: when the last one ended;
 *   limits     what the journal says about usage limits (limitRuns);
 *   running    the runs in flight, younger than STUCK_RUN_MS;
 *   held       the tasks that wait for an AI worker now: their campaign runs and is not blocked, their last error is a
 *              usage limit or the wait for a worker, and their retry time has not passed long ago (LIMIT_WAIT_GRACE_MS);
 *   refused    the campaigns whose next step waits for another campaign's change to be merged (a write-domain refusal);
 *   progressAt when a run last started or finished.
 */
function ask(store, now) {
  return {
    waiting: store.all("SELECT id, control, declaration, status, blocker, next_action FROM campaigns WHERE control IN ('registered', 'paused', 'cancel-requested')"),
    live: store.get('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?', now).n,
    lastLease: store.get('SELECT MAX(expires_at) AS at FROM leases').at ?? null,
    limits: limitRuns(store),
    running: store.get("SELECT COUNT(*) AS n FROM operations WHERE state IN ('recorded', 'dispatched') AND created_at > ?", now - STUCK_RUN_MS).n,
    held: store.all(`SELECT t.campaign_id AS campaign, t.task_id AS task, c.declaration, t.retry_at FROM tasks t
      JOIN campaigns c ON c.id = t.campaign_id
      WHERE c.control = 'registered' AND c.blocker IS NULL AND t.state IN ('pending', 'implemented')
      AND (t.last_error LIKE 'quota:%' OR t.last_error LIKE 'waiting for executor availability%')
      AND (t.retry_at IS NULL OR t.retry_at > ?)`, now - LIMIT_WAIT_GRACE_MS),
    refused: new Set(store.all("SELECT id FROM capacity WHERE scope = 'domain-refusal'").map((row) => row.id.slice(0, row.id.lastIndexOf('/')))),
    progressAt: Math.max(store.get('SELECT created_at AS at FROM operations ORDER BY rowid DESC LIMIT 1')?.at ?? 0,
      store.get("SELECT at FROM journal WHERE kind = 'operation-finished' ORDER BY seq DESC LIMIT 1")?.at ?? 0),
  };
}

/**
 * What one check finds: `condition`, the first condition that holds in the order of KINDS ({ kind, since, observedOnly?,
 * facts }), and `status`, one word for each condition:
 *   holds    it is found now;
 *   clear    there is proof that it is over: a lease is live, the store opens, the check ran through, nothing is left
 *            paused, work started;
 *   gone     it is not found, but nothing proves it over: no campaign needs a supervisor any more, no task waits for the
 *            limit any more, nothing is ready to start any more;
 *   unknown  it could not be judged: the store did not open, a condition above it holds, or a run is in flight.
 * `since` is taken from the files and rows where they say it (the STOP file's time, the last lease's end, the first
 * limit run of the tasks that wait now); null means only the watch's own first sight of it is known.
 * `open` names the open episodes ({ limit: { worker, since }, 'no-progress': { since } }), so the proof is about them.
 * The limit is about the worker tasks wait for now (limitRuns): a task waits for a worker when its own latest runs ended
 * on that worker's limit, its retry time has not passed long ago (LIMIT_WAIT_GRACE_MS), and no run of the worker that
 * started after such a run has returned a result. The limit's start is the earliest such run of the tasks waiting now
 * in the worker's present stretch of limit runs, so a limit run of weeks ago is neither an alarm nor a duration: not when
 * nobody waits for it, and not when a task ended on the same limit again after a pause in which nobody tried the worker.
 * `limitOver` is the one proof that ends a limit episode: a run of the episode's own worker returned a result, and it
 * started after the episode began and after every run of that worker that ended on the limit. Another worker's result
 * ends nothing, and neither does a run that started before a later limit run ended. One limit episode is open at a
 * time: while it is, another worker's limit is not found.
 * `store` may be null: then only the STOP file can be judged, and `blind` says why, 'store' (it does not open or
 * cannot be read) or 'watch' (it opens, but the watch's own check failed).
 */
export function farmStatus({ store, dataDir, now, processAlive = alive, open = {}, blind = 'store' }) {
  const status = Object.fromEntries(KINDS.map((kind) => [kind, 'unknown']));
  let limitOver = false;
  const holds = (kind, since, facts, extra = {}) => { status[kind] = 'holds'; return { condition: { kind, since, ...extra, facts }, status, limitOver }; };
  // With the store open every question was asked and answered (ask), whatever is found below and however early: the
  // store can be read and the watch's own check works. So a single failed check is never the start of a failure that
  // is told days later, and an alarm about the watch ends at the first check that works, also under a condition that
  // hides the ones below it. A check that fails never gets here.
  const asked = store ? ask(store, now) : null;
  if (asked) { status['store-unreadable'] = 'clear'; status['watch-failing'] = 'clear'; }
  // The watch's own failure came after the store opened: that much is proof that the store can be read again.
  else if (blind === 'watch') status['store-unreadable'] = 'clear';

  const stopAt = modified(join(dataDir, 'STOP'));
  const rebuild = unfinishedRebuild(dataDir, processAlive);
  const rebuildFacts = rebuild ? { phase: rebuild.phase, running: rebuild.running } : null;
  const waiting = asked?.waiting ?? [];
  const work = { campaigns: waiting.length, projects: new Set(waiting.map((row) => projectOf(row.declaration))).size };
  if (stopAt !== null) return holds('stopped', stopAt, { why: 'stop-file', rebuild: rebuildFacts, ...work });
  if (!asked) return holds(blind === 'watch' ? 'watch-failing' : 'store-unreadable', null, {}, { observedOnly: true });

  const { live, running, progressAt } = asked;
  if (!live && waiting.length) {
    // Every campaign that needs a controller has its lease renewed on every tick: none live means no controller runs.
    return holds('stopped', asked.lastLease, { why: 'no-lease', rebuild: rebuildFacts, ...work });
  }
  status.stopped = live ? 'clear' : 'gone';

  if (rebuild && !rebuild.running) {
    const paused = waiting.filter((row) => row.control === 'paused' && rebuild.paused.includes(row.id));
    if (paused.length) {
      return holds('rebuild-unfinished', rebuild.at, { phase: rebuild.phase, paused: paused.length,
        projects: new Set(paused.map((row) => projectOf(row.declaration))).size });
    }
  }
  // A rebuild at work again is not yet the end of an unfinished one.
  status['rebuild-unfinished'] = rebuild?.running ? 'unknown' : 'clear';

  // The usage limit: which worker the tasks that wait now wait for, and since when (limitRuns).
  const { ended, series, chains, good } = asked.limits;
  const mine = open.limit?.worker ?? '';
  limitOver = Boolean(open.limit) && !series.has(mine) && (good.get(mine) ?? -Infinity) > open.limit.since;
  const waits = new Map();
  for (const row of asked.held) {
    for (const [worker, since] of chains.get(`${row.campaign}\u0000${row.task}`) ?? []) {
      if (!waits.has(worker)) waits.set(worker, []);
      waits.get(worker).push({ since, retryAt: row.retry_at, project: projectOf(row.declaration) });
    }
  }
  const began = (worker) => Math.min(...waits.get(worker).map((task) => task.since));
  // One episode at a time: the open episode's own worker while it lasts, otherwise the worker whose tasks have waited longest.
  const worker = open.limit && !limitOver ? [mine].find((name) => waits.has(name))
    : [...waits.keys()].sort((a, b) => began(a) - began(b) || a.localeCompare(b))[0];
  if (worker !== undefined) {
    const tasks = waits.get(worker), since = began(worker);
    const tries = tasks.map((task) => task.retryAt).filter((at) => Number.isFinite(at) && at > now);
    // The runs are counted from the start the owner was told, which an open episode keeps.
    const from = open.limit && !limitOver ? Math.min(open.limit.since ?? since, since) : since;
    return holds('limit', since, { worker, runs: ended.get(worker).filter((at) => at >= from).length, tasks: tasks.length,
      projects: new Set(tasks.map((task) => task.project)).size, nextTry: tries.length ? Math.min(...tries) : null });
  }
  // No task waits for a limit now. While a run is in flight that says nothing: the waiting task may be the one running.
  status.limit = !open.limit && !series.size ? 'clear' : running ? 'unknown' : 'gone';

  // No progress: the supervisor says a campaign's next step may start, nothing is running, and nothing started or finished.
  // A step that waits for another campaign's change to be merged (a recorded write-domain refusal) waits rightly.
  const ready = waiting.filter((row) => row.control === 'registered' && !asked.refused.has(row.id) && !row.blocker && row.status === 'active' &&
    String(row.next_action ?? '').startsWith(READY_PREFIX));
  if (ready.length && !running) {
    // Only what the watch saw itself counts: a campaign that became ready a minute ago has not waited since the last run.
    return holds('no-progress', progressAt, { ready: ready.length, projects: new Set(ready.map((row) => projectOf(row.declaration))).size }, { observedOnly: true });
  }
  // Over when a run is open or something started or finished since the episode began; otherwise nothing is ready any more.
  status['no-progress'] = running || !open['no-progress'] || progressAt > open['no-progress'].since ? 'clear' : 'gone';
  return { condition: null, status, limitOver };
}

const utc = (ms) => { const iso = new Date(ms).toISOString(); return `${iso.slice(8, 10)}.${iso.slice(5, 7)} ${iso.slice(11, 16)} UTC`; };
/** A length of time in plain words: 40 min, 3 h 10 min, 3 d 18 h. */
export function span(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${Math.floor(hours / 24)} d`;
}
const count = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
const ofWorker = (facts) => (facts?.worker ? ` of ${facts.worker}` : '');
/** The end of an episode that was proven over. */
const OVER = Object.freeze({
  stopped: () => 'The farm runs again.',
  'store-unreadable': () => 'The store can be read again.',
  'watch-failing': () => 'The farm watch checks the farm again.',
  'rebuild-unfinished': () => 'The unfinished rebuild is settled: nothing is left paused by it.',
  limit: (facts) => `The AI usage limit${ofWorker(facts)} is back: a run started since has succeeded.`,
  'no-progress': () => 'Work starts and finishes again.',
});
/** The end of an episode whose condition is no longer found, without proof of a recovery. */
const GONE = Object.freeze({
  stopped: () => 'No campaign needs the supervisor any more.',
  limit: (facts) => `Nothing waits for the AI usage limit${ofWorker(facts)} any more; no run has succeeded on it yet.`,
  'no-progress': () => 'Nothing waits to start any more.',
});

/** The words of one message, in the shape alerts.mjs renderAlert takes. Counts, times and the worker's kind only: no name of a project or task. */
export function noticeMessage(episode, kind, now) {
  const { facts = {}, since } = episode;
  const base = { kind, project: 'AIWorks farm', class: CLASS[episode.kind], route: 'itself', link: null, tasks: [] };
  if (kind === 'resolved') {
    const gone = episode.ended === 'gone' ? GONE[episode.kind] : null;
    const until = gone ? episode.goneSince ?? now : now;
    return { ...base, blocked: `${(gone ?? OVER[episode.kind])(facts)} It lasted ${span(until - since)} (${utc(since)} to ${utc(until)}).`, impact: null, nextAction: null, safeState: null };
  }
  const lasted = `${span(now - since)} (since ${utc(since)})`;
  const repeat = `This repeats every ${span(REMINDER_EVERY_MS)} until it is over; one more message says when it ended.`;
  if (episode.kind === 'stopped') {
    const rebuild = !facts.rebuild ? '' : facts.rebuild.running ? ' A rebuild is running.' : ` A rebuild stopped after its step '${facts.rebuild.phase}' and did not finish.`;
    return { ...base,
      blocked: `The farm has been stopped for ${lasted}: ${facts.why === 'stop-file' ? 'the STOP file is present, so the supervisor does not run' : 'no supervisor holds the campaigns any more'}.${rebuild}`,
      impact: facts.campaigns ? `${count(facts.campaigns, 'campaign')} of ${count(facts.projects, 'project')} ${facts.campaigns === 1 ? 'waits' : 'wait'}; nothing starts or continues until the supervisor runs again.`
        : 'Nothing starts until the supervisor runs again.',
      // STOP belongs to a rebuild while one runs or is left unfinished: the way out is the rebuild, never removing STOP under it.
      nextAction: !facts.rebuild ? 'start it again: npm run rebuild, or remove the STOP file and start the task AIWorks Supervisor.'
        : facts.rebuild.running ? 'let the rebuild finish. If it has hung, end it and run npm run rebuild again: it continues from the step it stopped at.'
          : `run npm run rebuild again: it continues from the step it stopped at${facts.why === 'stop-file' ? '. Leave the STOP file where it is: the rebuild removes it itself when it starts the supervisor' : ''}.`,
      safeState: repeat };
  }
  if (episode.kind === 'store-unreadable') {
    return { ...base,
      blocked: `The supervisor's store (supervisor.db) has not opened for ${lasted}.`,
      impact: 'The supervisor needs the same store, so most likely nothing starts or continues; the watch cannot tell more until it opens.',
      nextAction: 'look at farm-watch/watch.log for the error and at the end of supervisor.log.',
      safeState: repeat };
  }
  if (episode.kind === 'watch-failing') {
    return { ...base,
      blocked: `The farm watch has not been able to check the farm for ${lasted}: its own check fails. The store itself opens.`,
      impact: 'Until the watch is repaired it reports a STOP file and nothing else: a supervisor that died, a used-up limit and work that does not start go unnoticed.',
      nextAction: 'look at farm-watch/watch.log for the error; it is a fault of the watch, not of the store.',
      safeState: repeat };
  }
  if (episode.kind === 'rebuild-unfinished') {
    return { ...base,
      blocked: `A rebuild did not finish: it stopped ${span(now - since)} ago (${utc(since)}) after its step '${facts.phase}', and ${count(facts.paused, 'campaign')} it paused ${facts.paused === 1 ? 'is' : 'are'} still paused.`,
      impact: 'The supervisor runs, but those campaigns do not until the rebuild finishes.',
      nextAction: 'run npm run rebuild again: it continues from the step it stopped at and resumes them.',
      safeState: repeat };
  }
  if (episode.kind === 'limit') {
    return { ...base,
      blocked: `The AI usage limit${ofWorker(facts)} has been used up for ${lasted}: ${count(facts.runs, 'run')} ended on it, and no run started after the last of them has succeeded.`,
      impact: `${count(facts.tasks, 'task')} of ${count(facts.projects, 'project')} ${facts.tasks === 1 ? 'waits' : 'wait'} for it. The supervisor tries again by itself${facts.nextTry ? `, next at ${utc(facts.nextTry)}` : ''}; development and transfers start first.`,
      nextAction: null,
      safeState: repeat };
  }
  return { ...base,
    blocked: `Nothing has started or finished for ${lasted}, although the supervisor runs and ${count(facts.ready, 'campaign')} ${facts.ready === 1 ? 'is' : 'are'} ready to start.`,
    impact: `Work of ${count(facts.projects, 'project')} waits.`,
    nextAction: 'look at the end of supervisor.log; npm run rebuild restarts the supervisor without losing work.',
    safeState: repeat };
}

/** The watch's record as it was written, or null when it is missing or not of this shape: then the watch starts clean. */
function readRecord(path) {
  const state = readJson(path);
  const numbers = (value, keys) => plain(value) && keys.every((key) => Number.isFinite(value[key]));
  const sound = plain(state) && state.version === 1 && Array.isArray(state.outbox)
    && state.outbox.every((item) => numbers(item, ['attempts']) && typeof item.key === 'string' && typeof item.state === 'string' && plain(item.message))
    && plain(state.episodes) && Object.entries(state.episodes).every(([kind, episode]) => KINDS.includes(kind) && numbers(episode, ['since', 'lastNoticeAt', 'reminders'])
      && episode.kind === kind && typeof episode.key === 'string')
    && plain(state.pending) && Object.entries(state.pending).every(([kind, pending]) => KINDS.includes(kind) && numbers(pending, ['firstSeenAt', 'seen', 'countedAt']));
  return sound ? state : null;
}

/**
 * One step of the record, without side effects: the state after this check and the messages it adds to the outbox.
 * `found` is farmStatus's answer. An episode starts once its condition has been seen CONFIRMATIONS times, the sights
 * CONFIRMATION_GAP_MS apart, and has lasted ALARM_AFTER_MS. It ends when its condition is proven over (`clear`), or, in
 * words that claim no recovery, when it has not been found for GONE_AFTER_MS (`gone`). A check that could not judge it
 * (`unknown`) changes nothing, so an unreadable store is never taken for a recovery. Reminders go out only while the
 * condition is the one found. The end is announced only when a message of the episode reached the owner (or may have):
 * an alarm that was muted, switched off or still held says nothing more.
 * `earlier` is what the log says was sent since the last logged end of an alarm of the kind (loggedStarts). A record
 * that is lost starts every alarm anew, one message per loss; so when MAX_STARTS_AFTER_LOSS alarms of the kind went out
 * in the last 24 hours under records that are gone, with no end of one written down since, the next start is recorded
 * but not sent. The owner was told, so its reminders and its end are still said. An outage that begins after a logged
 * end is a new one and is always told.
 */
export function advance(previous, found, now, { earlier = [] } = {}) {
  const { condition, status, limitOver = false } = found;
  // `createdAt` is when this record began: what the log says went out before then went out under a record that is gone.
  // A record from before this field is as old as can be.
  const state = { version: 1, createdAt: !previous ? now : Number.isFinite(previous.createdAt) ? previous.createdAt : 0,
    pending: structuredClone(previous?.pending ?? {}), episodes: structuredClone(previous?.episodes ?? {}),
    outbox: (previous?.outbox ?? []).map((item) => ({ ...item })) };
  const add = (episode, kind) => state.outbox.push({ key: `${episode.key}:${kind}`, class: CLASS[episode.kind], kind,
    message: noticeMessage(episode, kind, now), state: 'pending', attempts: 0, at: now });
  // Only the condition that was found speaks for itself; anything else that could not be judged stays as it is.
  const word = (kind) => (condition?.kind === kind ? 'holds' : status[kind] === 'holds' ? 'unknown' : status[kind] ?? 'unknown');
  const reached = (episode) => state.outbox.some((item) => item.key.startsWith(`${episode.key}:`) && ['delivered', 'unknown'].includes(item.state));
  const end = (episode, ended) => {
    // `told` outlives the outbox, which keeps only its last messages: a long episode still gets its closing message.
    const told = episode.told === true || reached(episode);
    for (const item of state.outbox) {
      if (item.key.startsWith(`${episode.key}:`) && item.state === 'pending') Object.assign(item, { state: 'obsolete', note: 'it was over before this was sent' });
    }
    if (told) add({ ...episode, ended }, 'resolved');
    delete state.episodes[episode.kind];
  };
  for (const episode of Object.values(state.episodes)) {
    if (reached(episode)) episode.told = true;
    const verdict = episode.kind === 'limit' && limitOver ? 'clear' : word(episode.kind);
    if (verdict === 'clear') end(episode, 'clear');
    else if (verdict === 'gone') {
      episode.goneSince ??= now;
      if (now - episode.goneSince >= GONE_AFTER_MS) end(episode, 'gone');
    } else if (verdict === 'holds') {
      episode.goneSince = null;
      episode.facts = condition.facts;
      if (now - episode.lastNoticeAt >= REMINDER_EVERY_MS) {
        episode.reminders += 1;
        episode.lastNoticeAt = now;
        add(episode, `reminder-${episode.reminders}`);
      }
    }
  }
  for (const kind of Object.keys(state.pending)) {
    if (['clear', 'gone'].includes(word(kind))) delete state.pending[kind];
  }
  if (condition && !state.episodes[condition.kind]) {
    const kind = condition.kind;
    const seen = state.pending[kind];
    const pending = !seen ? { firstSeenAt: now, seen: 1, countedAt: now }
      : now - seen.countedAt >= CONFIRMATION_GAP_MS ? { ...seen, seen: seen.seen + 1, countedAt: now } : seen;
    state.pending[kind] = pending;
    const since = condition.observedOnly ? Math.max(condition.since ?? 0, pending.firstSeenAt) : condition.since ?? pending.firstSeenAt;
    if (pending.seen >= CONFIRMATIONS && now - since >= ALARM_AFTER_MS[kind]) {
      const repeats = earlier.filter((entry) => entry.kind === kind && now - entry.at < DAY_MS && entry.at < state.createdAt).length;
      const repeated = repeats >= MAX_STARTS_AFTER_LOSS;
      // The key names this episode alone: the same condition found again after its end is a new one.
      state.episodes[kind] = { kind, key: `farm:${kind}:${now}`, since, startedAt: now, lastNoticeAt: now, reminders: 0, goneSince: null, facts: condition.facts,
        ...(repeated ? { told: true } : {}) };
      delete state.pending[kind];
      add(state.episodes[kind], 'initial');
      if (repeated) {
        Object.assign(state.outbox.at(-1), { state: 'held-back',
          note: `the watch's record was lost and this alarm already went out ${repeats} times in the last 24 hours; it is not sent again` });
      }
    }
  }
  return state;
}

/**
 * Hand the pending messages to the transport, as the supervisor's outbox does (controller.mjs drainOwnerNotifications):
 * the owner's rules decide first (mute, or hold in quiet hours), the attempt is written to the state file before the
 * effect, and a transport that cannot deduplicate (Telegram) never sends a message twice: one that may have arrived
 * becomes `unknown`. `live` false (alerts are not switched on) records the message as `not-sent`.
 */
export async function deliver(state, { transport, live, rules, now, persist }) {
  for (const item of state.outbox) {
    if (item.state === 'sending') Object.assign(item, { state: 'unknown', note: 'the check stopped while sending; it may have arrived, so it is not sent again' });
  }
  for (const item of state.outbox.filter((entry) => entry.state === 'pending')) {
    if (!live) { Object.assign(item, { state: 'not-sent', note: NOT_ON }); continue; }
    const decision = alertDecision(item, rules, now);
    if (decision === 'mute') { Object.assign(item, { state: 'muted', note: "the owner's alert rules mute it" }); continue; }
    if (decision === 'hold') { item.note = "held by the owner's alert rules (quiet hours); it is sent when they end"; continue; }
    const once = transport.dedup === 'none';
    Object.assign(item, { attempts: item.attempts + 1, state: once ? 'sending' : 'pending' });
    persist();
    const message = outsideMessage(item.message);
    let answer;
    try {
      // The end of an episode is a notice, not an incident: its title carries no class.
      answer = await transport.send({ key: item.key, message, alert: renderAlert(item.kind === 'resolved' ? { ...message, class: null } : message) });
    } catch (error) { answer = { delivered: false, outcome: once ? 'unknown' : 'retry', receipt: String(error?.message ?? error) }; }
    const outcome = answer?.delivered === true ? 'delivered' : answer?.outcome ?? (once ? 'unknown' : 'retry');
    item.state = outcome === 'delivered' ? 'delivered' : outcome === 'retry' ? (item.attempts >= MAX_SEND_ATTEMPTS ? 'failed' : 'pending')
      : outcome === 'rejected' ? 'failed' : 'unknown';
    item.note = typeof answer?.receipt === 'string' ? answer.receipt.slice(0, 300) : null;
    persist();
  }
}

/**
 * One check. `dryRun` reads the store and the files and returns what it found and whether a message could leave:
 * nothing is written and nothing is sent. `transport` and `processAlive` are for tests; the task passes neither.
 * A check that fails as a whole throws; scripts/supervisor/farm-watch.mjs writes the reason to the log (logFailure).
 */
export async function watchOnce({ dataDir, now = Date.now(), dryRun = false, transport = undefined, processAlive = alive }) {
  const dir = join(dataDir, 'farm-watch');
  const path = join(dir, 'state.json');
  const say = (line) => { if (!dryRun) note(dir, now, line); };
  const before = readRecord(path);
  if (!before && existsSync(path)) say('state.json is not a record of this watch; starting clean');
  const open = Object.fromEntries(Object.values(before?.episodes ?? {}).map((episode) => [episode.kind, { since: episode.since, worker: episode.facts?.worker }]));
  let store = null, found, blind = null;
  try {
    try { store = new Store(join(dataDir, 'supervisor.db'), { readOnly: true }); }
    catch (error) { blind = 'store'; say(`the store could not be read: ${error.message}`); }
    if (store) {
      try { found = farmStatus({ store, dataDir, now, processAlive, open }); }
      catch (error) {
        // A store that opens and then cannot be read is as unreadable as one that does not open. Any other failure in
        // there is the watch's own (a query that does not fit this store, a fault in its code): it is said as that and
        // never as the store's.
        blind = storeFault(error) ? 'store' : 'watch';
        say(blind === 'store' ? `the store could not be read: ${error.message}` : `the watch's own check failed (not the store): ${error.stack ?? error.message}`);
        if (blind === 'store') { try { store.close(); } catch { /* it is already of no use */ } store = null; }
      }
    }
    if (blind) found = farmStatus({ store: null, dataDir, now, processAlive, open, blind });
    const config = readJson(join(dataDir, 'config.json')) ?? {};
    const sender = transport === undefined ? configuredTransport(config, { store, now: () => now }) : transport;
    const live = switchedOn(config, sender);
    if (dryRun) return { condition: found.condition, status: found.status, alerts: live ? `on, through ${sender.name ?? 'the configured transport'}` : NOT_ON, dryRun: true };
    const state = advance(before, found, now, { earlier: loggedStarts(dir) });
    const persist = () => writeAtomic(path, `${JSON.stringify({ ...state, checkedAt: now, outbox: state.outbox.slice(-KEPT_MESSAGES) }, null, 2)}\n`);
    try { mkdirSync(dir, { recursive: true }); persist(); }
    catch (error) {
      // Nothing is sent without the record: a message that is not remembered would go out again at every check.
      // writeAtomic leaves its temporary file when the rename fails; one per check would pile up.
      try { rmSync(`${path}.${process.pid}.tmp`, { force: true }); } catch { /* it stays */ }
      const waiting = state.outbox.filter((item) => item.state === 'pending').length;
      throw Object.assign(new Error(`the watch's record cannot be written (${error.code ?? error.message}), so nothing is sent: a message that is not `
        + `remembered would go out again at every check. ${waiting ? `${count(waiting, 'message')} for the owner ${waiting === 1 ? 'waits' : 'wait'}` : 'No message waits'}`),
      { code: 'WATCH_RECORD_NOT_WRITTEN' });
    }
    let rules = DEFAULT_RULES;
    try { if (store) rules = currentAlertRules(store).rules; } catch { /* a store without the rules table: the defaults */ }
    const known = new Map((before?.outbox ?? []).map((item) => [item.key, `${item.state} ${item.attempts}`]));
    await deliver(state, { transport: sender, live, rules, now, persist });
    persist();
    // One line for every message whose fate changed, a failed attempt included: what was tried, and what the transport said.
    const changed = state.outbox.filter((item) => known.get(item.key) !== `${item.state} ${item.attempts}`);
    for (const item of changed) say(`${item.key} ${fate(item)}`);
    return { condition: found.condition ? { kind: found.condition.kind, since: found.condition.since } : null, episodes: Object.keys(state.episodes),
      messages: changed.map((item) => `${item.key} ${item.state}`) };
  } finally { store?.close(); }
}

/**
 * One test message through the transport and the switches a real alarm uses: after an installation it proves that the
 * watch's own process reaches the owner, without waiting for an outage. Only config.json is read; the store and the
 * watch's record are not touched, and the owner's alert rules are not asked, since the operator sends it on purpose.
 */
export async function sendTest({ dataDir, now = Date.now(), transport = undefined }) {
  const config = readJson(join(dataDir, 'config.json')) ?? {};
  const sender = transport === undefined ? configuredTransport(config, { store: null, now: () => now }) : transport;
  if (!switchedOn(config, sender)) return { outcome: 'not-sent', note: NOT_ON };
  const message = outsideMessage({ kind: 'test', project: 'AIWorks farm', class: null, route: 'itself', link: null, tasks: [],
    blocked: 'This is a test of the farm watch: it can reach you. Nothing is wrong.', impact: null, nextAction: null, safeState: null });
  let answer;
  try { answer = await sender.send({ key: `farm:test:${now}`, message, alert: renderAlert(message) }); }
  catch (error) { answer = { delivered: false, outcome: 'unknown', receipt: String(error?.message ?? error) }; }
  return { outcome: answer?.delivered === true ? 'delivered' : answer?.outcome ?? 'unknown', note: typeof answer?.receipt === 'string' ? answer.receipt.slice(0, 300) : null };
}
