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
//   rebuild-unfinished  a rebuild left its state file behind, no rebuild is running, and campaigns it paused are still paused;
//   limit               runs of one AI worker have ended on its usage limit since its last run that succeeded, and tasks
//                       wait for a worker;
//   no-progress         the supervisor runs, campaigns are ready to start, nothing is running, and nothing has started or
//                       finished.
// A condition is an episode: one message when it has lasted its threshold, a reminder every REMINDER_EVERY_MS, and one
// message when it is over, saying how long it lasted. An episode ends on proof only (farmStatus): a check that could not
// judge it, because the store did not open or a condition above it holds, changes nothing. A normal rebuild keeps the farm
// stopped for minutes, far below the threshold, so it sends nothing. What was sent is kept in
// <data>/farm-watch/state.json: the store is never written.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
const KINDS = Object.freeze(['stopped', 'store-unreadable', 'rebuild-unfinished', 'limit', 'no-progress']);
const CLASS = Object.freeze({ stopped: 'B5', 'store-unreadable': 'B5', 'rebuild-unfinished': 'B5', 'no-progress': 'B5', limit: 'B4' });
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
 */
function note(dir, now, line) {
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'watch.log');
    let size = 0;
    try { size = statSync(path).size; } catch { /* no log yet */ }
    if (size > LOG_MAX_BYTES) writeFileSync(path, `${readFileSync(path, 'utf8').split('\n').filter(Boolean).slice(-LOG_KEPT_LINES).join('\n')}\n`);
    appendFileSync(path, `${new Date(now).toISOString()} ${String(line).replace(/\s+/g, ' ').slice(0, 500)}\n`);
  } catch { /* the log is a convenience: it never fails a check */ }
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
 * What one check finds: `condition`, the first condition that holds in the order of KINDS ({ kind, since, observedOnly?,
 * facts }), and `status`, one word for each condition:
 *   holds    it is found now;
 *   clear    there is proof that it is over: a lease is live, the store opens, nothing is left paused, work started;
 *   gone     it is not found, but nothing proves it over: no campaign needs a supervisor any more, no task waits for the
 *            limit any more, nothing is ready to start any more;
 *   unknown  it could not be judged: the store did not open, a condition above it holds, or a run is in flight.
 * `since` is taken from the files and rows where they say it (the STOP file's time, the last lease's end, the first run
 * that ended on the limit); null means only the watch's own first sight of it is known.
 * `open` names the open episodes ({ limit: { worker, since }, 'no-progress': { since } }), so the proof is about them.
 * `limitOver` is the one proof that ends a limit episode: a run of the episode's own worker returned a result after the
 * episode began. The journal says which worker a finished run belongs to (`executor` of `operation-finished`), so the
 * limit is judged per worker: another worker's result ends nothing. A waiting task does not say in a field which worker
 * it waits for, so the count of waiting tasks is the farm's, not the worker's.
 * `store` may be null (it could not be opened): then only the STOP file can be judged.
 */
export function farmStatus({ store, dataDir, now, processAlive = alive, open = {} }) {
  const status = Object.fromEntries(KINDS.map((kind) => [kind, 'unknown']));
  let limitOver = false;
  const holds = (kind, since, facts, extra = {}) => { status[kind] = 'holds'; return { condition: { kind, since, ...extra, facts }, status, limitOver }; };

  const stopAt = modified(join(dataDir, 'STOP'));
  const rebuild = unfinishedRebuild(dataDir, processAlive);
  const rebuildFacts = rebuild ? { phase: rebuild.phase, running: rebuild.running } : null;
  const waiting = store ? store.all("SELECT id, control, declaration, status, blocker, next_action FROM campaigns WHERE control IN ('registered', 'paused', 'cancel-requested')") : [];
  const work = { campaigns: waiting.length, projects: new Set(waiting.map((row) => projectOf(row.declaration))).size };
  if (stopAt !== null) return holds('stopped', stopAt, { why: 'stop-file', rebuild: rebuildFacts, ...work });
  if (!store) return holds('store-unreadable', null, {}, { observedOnly: true });
  status['store-unreadable'] = 'clear';

  const live = store.get('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?', now).n;
  if (!live && waiting.length) {
    // Every campaign that needs a controller has its lease renewed on every tick: none live means no controller runs.
    return holds('stopped', store.get('SELECT MAX(expires_at) AS at FROM leases').at ?? null, { why: 'no-lease', rebuild: rebuildFacts, ...work });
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

  // The usage limit, per worker: since that worker's last run that returned a result, its runs ended on the limit.
  const top = store.get('SELECT MAX(seq) AS seq FROM journal').seq ?? 0;
  const exhausted = new Map(), succeeded = new Map();
  for (const row of store.all(`SELECT at, json_extract(detail, '$.executor') AS worker, json_extract(detail, '$.class') AS class FROM journal
    WHERE seq > ? AND kind = 'operation-finished' ORDER BY seq`, top - JOURNAL_TAIL_ROWS)) {
    const worker = row.worker ?? '';
    if (row.class === 'result') { succeeded.set(worker, row.at); exhausted.delete(worker); }
    else if (row.class === 'quota') exhausted.set(worker, { runs: (exhausted.get(worker)?.runs ?? 0) + 1, first: exhausted.get(worker)?.first ?? row.at });
  }
  const running = store.get("SELECT COUNT(*) AS n FROM operations WHERE state IN ('recorded', 'dispatched') AND created_at > ?", now - STUCK_RUN_MS).n;
  limitOver = Boolean(open.limit) && (succeeded.get(open.limit.worker ?? '') ?? 0) > open.limit.since;
  if (exhausted.size) {
    const held = store.all(`SELECT c.declaration, t.retry_at FROM tasks t JOIN campaigns c ON c.id = t.campaign_id
      WHERE c.control = 'registered' AND c.blocker IS NULL AND t.state IN ('pending', 'implemented')
      AND (t.last_error LIKE 'quota:%' OR t.last_error LIKE 'waiting for executor availability%')`);
    // One episode at a time: the open episode's own worker while it lasts, otherwise the worker whose limit went first.
    const worker = open.limit && !limitOver ? [open.limit.worker ?? ''].find((name) => exhausted.has(name))
      : [...exhausted.keys()].sort((a, b) => exhausted.get(a).first - exhausted.get(b).first)[0];
    if (worker !== undefined && held.length) {
      const tries = held.map((row) => row.retry_at).filter((at) => Number.isFinite(at) && at > now);
      return holds('limit', exhausted.get(worker).first, { worker, runs: exhausted.get(worker).runs, tasks: held.length,
        projects: new Set(held.map((row) => projectOf(row.declaration))).size, nextTry: tries.length ? Math.min(...tries) : null });
    }
  }
  // No task waits for a worker now. While a run is in flight that says nothing: the waiting task may be the one running.
  status.limit = !open.limit && !exhausted.size ? 'clear' : running ? 'unknown' : 'gone';

  // No progress: the supervisor says a campaign's next step may start, nothing is running, and nothing started or finished.
  // A step that waits for another campaign's change to be merged (a recorded write-domain refusal) waits rightly.
  const refused = new Set(store.all("SELECT id FROM capacity WHERE scope = 'domain-refusal'").map((row) => row.id.slice(0, row.id.lastIndexOf('/'))));
  const ready = waiting.filter((row) => row.control === 'registered' && !refused.has(row.id) && !row.blocker && row.status === 'active' &&
    String(row.next_action ?? '').startsWith(READY_PREFIX));
  const progressAt = Math.max(store.get('SELECT created_at AS at FROM operations ORDER BY rowid DESC LIMIT 1')?.at ?? 0,
    store.get("SELECT at FROM journal WHERE kind = 'operation-finished' ORDER BY seq DESC LIMIT 1")?.at ?? 0);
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
  'rebuild-unfinished': () => 'The unfinished rebuild is settled: nothing is left paused by it.',
  limit: (facts) => `The AI usage limit${ofWorker(facts)} is back: a run succeeded again.`,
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
          : 'run npm run rebuild again: it continues from the step it stopped at.',
      safeState: repeat };
  }
  if (episode.kind === 'store-unreadable') {
    return { ...base,
      blocked: `The supervisor's store (supervisor.db) has not opened for ${lasted}.`,
      impact: 'The supervisor needs the same store, so most likely nothing starts or continues; the watch cannot tell more until it opens.',
      nextAction: 'look at farm-watch/watch.log for the error and at the end of supervisor.log.',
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
      blocked: `The AI usage limit${ofWorker(facts)} has been used up for ${lasted}: ${count(facts.runs, 'run')} ended on it and none has succeeded since.`,
      impact: `${count(facts.tasks, 'task')} of ${count(facts.projects, 'project')} ${facts.tasks === 1 ? 'waits' : 'wait'}. The supervisor tries again by itself${facts.nextTry ? `, next at ${utc(facts.nextTry)}` : ''}; development and transfers start first.`,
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
 */
export function advance(previous, found, now) {
  const { condition, status, limitOver = false } = found;
  const state = { version: 1, pending: structuredClone(previous?.pending ?? {}), episodes: structuredClone(previous?.episodes ?? {}),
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
      // The key names this episode alone: the same condition found again after its end is a new one.
      state.episodes[kind] = { kind, key: `farm:${kind}:${now}`, since, startedAt: now, lastNoticeAt: now, reminders: 0, goneSince: null, facts: condition.facts };
      delete state.pending[kind];
      add(state.episodes[kind], 'initial');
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
    if (decision === 'hold') continue;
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
 * One check. `dryRun` reads the store and the files and returns what it found: nothing is written and nothing is sent.
 * `transport` and `processAlive` are for tests; the task passes neither.
 */
export async function watchOnce({ dataDir, now = Date.now(), dryRun = false, transport = undefined, processAlive = alive }) {
  const dir = join(dataDir, 'farm-watch');
  const path = join(dir, 'state.json');
  const say = (line) => { if (!dryRun) note(dir, now, line); };
  const before = readRecord(path);
  if (!before && existsSync(path)) say('state.json is not a record of this watch; starting clean');
  const open = Object.fromEntries(Object.values(before?.episodes ?? {}).map((episode) => [episode.kind, { since: episode.since, worker: episode.facts?.worker }]));
  let store = null, found;
  try {
    // A store that opens and then cannot be queried is as unreadable as one that does not open.
    try {
      store = new Store(join(dataDir, 'supervisor.db'), { readOnly: true });
      found = farmStatus({ store, dataDir, now, processAlive, open });
    } catch (error) {
      say(`the store could not be read: ${error.message}`);
      try { store?.close(); } catch { /* it never opened properly */ }
      store = null;
      found = farmStatus({ store: null, dataDir, now, processAlive, open });
    }
    if (dryRun) return { condition: found.condition, status: found.status, dryRun: true };
    const config = readJson(join(dataDir, 'config.json')) ?? {};
    mkdirSync(dir, { recursive: true });
    const state = advance(before, found, now);
    const persist = () => writeAtomic(path, `${JSON.stringify({ ...state, checkedAt: now, outbox: state.outbox.slice(-KEPT_MESSAGES) }, null, 2)}\n`);
    persist();
    const sender = transport === undefined ? configuredTransport(config, { store, now: () => now }) : transport;
    let rules = DEFAULT_RULES;
    try { if (store) rules = currentAlertRules(store).rules; } catch { /* a store without the rules table: the defaults */ }
    const known = new Map((before?.outbox ?? []).map((item) => [item.key, item.state]));
    await deliver(state, { transport: sender, live: switchedOn(config, sender), rules, now, persist });
    persist();
    const changed = state.outbox.filter((item) => known.get(item.key) !== item.state).map((item) => `${item.key} ${item.state}`);
    for (const line of changed) say(line);
    return { condition: found.condition ? { kind: found.condition.kind, since: found.condition.since } : null, episodes: Object.keys(state.episodes), messages: changed };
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
