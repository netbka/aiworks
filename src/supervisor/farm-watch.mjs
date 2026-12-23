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
//   rebuild-unfinished  a rebuild left its state file behind, no rebuild is running, and campaigns it paused are still paused;
//   limit               runs have ended on the AI usage limit since the last run that succeeded, and tasks wait for it;
//   no-progress         the supervisor runs, campaigns are ready to start, nothing is running, and nothing has started or
//                       finished.
// A condition is an episode: one message when it has lasted its threshold, a reminder every REMINDER_EVERY_MS, and one
// message when it is over, saying how long it lasted. A normal rebuild keeps the farm stopped for minutes, far below
// the threshold, so it sends nothing. What was sent is kept in <data>/farm-watch/state.json: the store is never written.
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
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
  'rebuild-unfinished': 30 * 60_000,
  limit: 20 * 60_000,
  'no-progress': 90 * 60_000,
});
/** A condition must be seen by this many checks in a row: one check right after the computer starts proves nothing. */
export const CONFIRMATIONS = 2;
/** A reminder while the condition lasts: at most four a day. */
export const REMINDER_EVERY_MS = 6 * 3_600_000;
/** An open run older than this no longer counts as "something is running" for the no-progress check. */
export const STUCK_RUN_MS = 12 * 3_600_000;
/** A message that certainly did not arrive is tried again on the next checks, this many times in all. */
export const MAX_SEND_ATTEMPTS = 5;
/** How the supervisor words a campaign whose next step may start now (controller.mjs settle writes it to next_action). */
export const READY_PREFIX = 'dispatch ';
const KEPT_MESSAGES = 40;
const NOT_ON = 'owner alerts are not switched on in config.json (ownerIntervention.deliver, alerts.transport)';
const switchedOn = (config, sender) => config.ownerIntervention?.enabled === true && config.ownerIntervention?.deliver === true && sender?.live === true;
const CLASS = Object.freeze({ stopped: 'B5', 'rebuild-unfinished': 'B5', 'no-progress': 'B5', limit: 'B4' });

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const modified = (path) => { try { return Math.round(statSync(path).mtimeMs); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const projectOf = (declaration) => `${declaration?.target?.tenantId}\u0000${declaration?.target?.projectId}`;

/** A rebuild that left its state file behind (src/supervisor/rebuild.mjs), or null. `running`: its process still holds the lock. */
function unfinishedRebuild(dataDir, processAlive) {
  const path = join(dataDir, 'rebuild', 'state.json');
  const state = readJson(path);
  if (!state || typeof state !== 'object') return null;
  const lock = readJson(join(dirname(dataDir), 'runtime-maintenance.lock'));
  return { id: String(state.id ?? ''), phase: String(state.phase ?? 'unknown'), at: modified(path),
    paused: Array.isArray(state.paused) ? state.paused.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
    running: Number.isSafeInteger(lock?.pid) && processAlive(lock.pid) };
}

/**
 * The one condition that holds now, or null: { kind, since, observedOnly?, facts }. `since` is taken from the files and
 * rows where they say it (the STOP file's time, the last lease's end, the first run that ended on the limit); null means
 * only the watch's own first sight of it is known. Checked in the order of the list at the top: a stopped supervisor
 * explains everything below it. `store` may be null (the store could not be opened): the files still decide.
 */
export function farmCondition({ store, dataDir, now, processAlive = alive }) {
  const stopAt = modified(join(dataDir, 'STOP'));
  const rebuild = unfinishedRebuild(dataDir, processAlive);
  const waiting = store ? store.all("SELECT id, control, declaration, status, blocker, next_action FROM campaigns WHERE control IN ('registered', 'paused', 'cancel-requested')") : [];
  const work = { campaigns: waiting.length, projects: new Set(waiting.map((row) => projectOf(row.declaration))).size };
  const rebuildFacts = rebuild ? { phase: rebuild.phase, running: rebuild.running } : null;
  if (stopAt !== null) return { kind: 'stopped', since: stopAt, facts: { why: 'stop-file', rebuild: rebuildFacts, ...work } };
  if (!store) return null;
  const live = store.get('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?', now).n;
  if (!live && waiting.length) {
    // Every campaign that needs a controller has its lease renewed on every tick: none live means no controller runs.
    const ended = store.get('SELECT MAX(expires_at) AS at FROM leases').at;
    return { kind: 'stopped', since: ended ?? null, facts: { why: 'no-lease', rebuild: rebuildFacts, ...work } };
  }
  if (rebuild && !rebuild.running) {
    const paused = waiting.filter((row) => row.control === 'paused' && rebuild.paused.includes(row.id));
    if (paused.length) {
      return { kind: 'rebuild-unfinished', since: rebuild.at, facts: { phase: rebuild.phase, paused: paused.length,
        projects: new Set(paused.map((row) => projectOf(row.declaration))).size } };
    }
  }
  // The usage limit: since the last run that returned a result, runs ended on the limit, and tasks still wait for it.
  // The journal is read newest first by its key, so neither read scans it.
  const result = store.get("SELECT seq FROM journal WHERE kind = 'operation-finished' AND json_extract(detail, '$.class') = 'result' ORDER BY seq DESC LIMIT 1");
  const quota = store.get(`SELECT COUNT(*) AS n, MIN(at) AS first FROM journal WHERE seq > ? AND kind = 'operation-finished'
    AND json_extract(detail, '$.class') = 'quota'`, result?.seq ?? 0);
  if (quota.n) {
    const held = store.all(`SELECT c.declaration, t.retry_at FROM tasks t JOIN campaigns c ON c.id = t.campaign_id
      WHERE c.control = 'registered' AND c.blocker IS NULL AND t.state IN ('pending', 'implemented')
      AND (t.last_error LIKE 'quota:%' OR t.last_error LIKE 'waiting for executor availability%')`);
    if (held.length) {
      const tries = held.map((row) => row.retry_at).filter((at) => Number.isFinite(at) && at > now);
      return { kind: 'limit', since: quota.first, facts: { runs: quota.n, tasks: held.length,
        projects: new Set(held.map((row) => projectOf(row.declaration))).size, nextTry: tries.length ? Math.min(...tries) : null } };
    }
  }
  // No progress: the supervisor says a campaign's next step may start, nothing is running, and nothing started or finished.
  // A step that waits for another campaign's change to be merged (a recorded write-domain refusal) waits rightly.
  const refused = new Set(store.all("SELECT id FROM capacity WHERE scope = 'domain-refusal'").map((row) => row.id.slice(0, row.id.lastIndexOf('/'))));
  const ready = waiting.filter((row) => row.control === 'registered' && !refused.has(row.id) && !row.blocker && row.status === 'active' &&
    String(row.next_action ?? '').startsWith(READY_PREFIX));
  const running = store.get("SELECT COUNT(*) AS n FROM operations WHERE state IN ('recorded', 'dispatched') AND created_at > ?", now - STUCK_RUN_MS).n;
  if (ready.length && !running) {
    const started = store.get('SELECT created_at AS at FROM operations ORDER BY rowid DESC LIMIT 1')?.at ?? 0;
    const finished = store.get("SELECT at FROM journal WHERE kind = 'operation-finished' ORDER BY seq DESC LIMIT 1")?.at ?? 0;
    // Only what the watch saw itself counts: a campaign that became ready a minute ago has not waited since the last run.
    return { kind: 'no-progress', since: Math.max(started, finished), observedOnly: true, facts: { ready: ready.length,
      projects: new Set(ready.map((row) => projectOf(row.declaration))).size } };
  }
  return null;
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
const OVER = Object.freeze({
  stopped: 'The farm runs again.',
  'rebuild-unfinished': 'The unfinished rebuild is settled: nothing is left paused by it.',
  limit: 'The AI usage limit is back: runs succeed again.',
  'no-progress': 'Work starts and finishes again.',
});

/** The words of one message, in the shape alerts.mjs renderAlert takes. Counts and times only: no name of a project or task. */
export function noticeMessage(episode, kind, now) {
  const { facts = {}, since } = episode;
  const base = { kind, project: 'AIWorks farm', class: CLASS[episode.kind], route: 'itself', link: null, tasks: [] };
  if (kind === 'resolved') {
    return { ...base, blocked: `${OVER[episode.kind]} It lasted ${span(now - since)} (${utc(since)} to ${utc(now)}).`, impact: null, nextAction: null, safeState: null };
  }
  const lasted = `${span(now - since)} (since ${utc(since)})`;
  const repeat = `This repeats every ${span(REMINDER_EVERY_MS)} until it is over; one more message says when it ended.`;
  if (episode.kind === 'stopped') {
    const rebuild = !facts.rebuild ? '' : facts.rebuild.running ? ' A rebuild is running.' : ` A rebuild stopped after its step '${facts.rebuild.phase}' and did not finish.`;
    return { ...base,
      blocked: `The farm has been stopped for ${lasted}: ${facts.why === 'stop-file' ? 'the STOP file is present, so the supervisor does not run' : 'no supervisor holds the campaigns any more'}.${rebuild}`,
      impact: facts.campaigns ? `${count(facts.campaigns, 'campaign')} of ${count(facts.projects, 'project')} ${facts.campaigns === 1 ? 'waits' : 'wait'}; nothing starts or continues until the supervisor runs again.`
        : 'Nothing starts until the supervisor runs again.',
      nextAction: facts.rebuild && !facts.rebuild.running ? 'run npm run rebuild again: it continues from the step it stopped at.'
        : 'start it again: npm run rebuild, or remove the STOP file and start the task AIWorks Supervisor.',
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
      blocked: `The AI usage limit has been used up for ${lasted}: ${count(facts.runs, 'run')} ended on it and none has succeeded since.`,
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

/**
 * One step of the episode record, without side effects: the state after this check and the messages it adds to the
 * outbox. `condition` is farmCondition's answer. An episode starts once its condition has been seen CONFIRMATIONS times
 * in a row and has lasted ALARM_AFTER_MS; it ends at the first check that no longer finds it. The end is announced only
 * when the start reached the owner (or may have): an alarm that was muted, switched off or still held says nothing more.
 */
export function advance(previous, condition, now) {
  const state = { version: 1, pending: previous?.pending ?? null, episode: previous?.episode ? { ...previous.episode } : null,
    outbox: (previous?.outbox ?? []).map((item) => ({ ...item })) };
  const add = (episode, kind) => state.outbox.push({ key: `${episode.key}:${kind}`, class: CLASS[episode.kind], kind,
    message: noticeMessage(episode, kind, now), state: 'pending', attempts: 0, at: now });
  if (state.episode && condition?.kind !== state.episode.kind) {
    const episode = state.episode;
    const first = state.outbox.find((item) => item.key === `${episode.key}:initial`);
    for (const item of state.outbox) {
      if (item.key.startsWith(`${episode.key}:`) && item.state === 'pending') Object.assign(item, { state: 'obsolete', note: 'it was over before this was sent' });
    }
    if (['delivered', 'unknown'].includes(first?.state)) add(episode, 'resolved');
    state.episode = null;
  }
  if (!condition) { state.pending = null; return state; }
  if (state.episode) {
    const episode = state.episode;
    episode.facts = condition.facts;
    if (now - episode.lastNoticeAt >= REMINDER_EVERY_MS) {
      episode.reminders += 1;
      episode.lastNoticeAt = now;
      add(episode, `reminder-${episode.reminders}`);
    }
    return state;
  }
  const pending = state.pending?.kind === condition.kind ? { ...state.pending, seen: state.pending.seen + 1 } : { kind: condition.kind, firstSeenAt: now, seen: 1 };
  state.pending = pending;
  const since = condition.observedOnly ? Math.max(condition.since ?? 0, pending.firstSeenAt) : condition.since ?? pending.firstSeenAt;
  if (pending.seen >= CONFIRMATIONS && now - since >= ALARM_AFTER_MS[condition.kind]) {
    state.episode = { kind: condition.kind, key: `farm:${condition.kind}:${since}`, since, startedAt: now, lastNoticeAt: now, reminders: 0, facts: condition.facts };
    state.pending = null;
    add(state.episode, 'initial');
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
export async function watchOnce({ dataDir, now = Date.now(), dryRun = false, transport = undefined, processAlive = alive, log = () => {} }) {
  let store = null;
  try { store = new Store(join(dataDir, 'supervisor.db'), { readOnly: true }); } catch (error) { log(`the store could not be read: ${error.message}`); }
  try {
    const condition = farmCondition({ store, dataDir, now, processAlive });
    if (dryRun) return { condition, dryRun: true };
    const config = readJson(join(dataDir, 'config.json')) ?? {};
    const dir = join(dataDir, 'farm-watch');
    const path = join(dir, 'state.json');
    mkdirSync(dir, { recursive: true });
    const before = readJson(path);
    const state = advance(before, condition, now);
    const persist = () => writeAtomic(path, `${JSON.stringify({ ...state, checkedAt: now, outbox: state.outbox.slice(-KEPT_MESSAGES) }, null, 2)}\n`);
    persist();
    const sender = transport === undefined ? configuredTransport(config, { store, now: () => now }) : transport;
    const live = switchedOn(config, sender);
    let rules = DEFAULT_RULES;
    try { if (store) rules = currentAlertRules(store).rules; } catch { /* a store without the rules table: the defaults */ }
    const known = new Map((before?.outbox ?? []).map((item) => [item.key, item.state]));
    await deliver(state, { transport: sender, live, rules, now, persist });
    persist();
    const changed = state.outbox.filter((item) => known.get(item.key) !== item.state).map((item) => `${item.key} ${item.state}`);
    for (const line of changed) {
      try { appendFileSync(join(dir, 'watch.log'), `${new Date(now).toISOString()} ${line}\n`); } catch { /* the log is a convenience */ }
    }
    return { condition: condition ? { kind: condition.kind, since: condition.since } : null, episode: state.episode?.kind ?? null, messages: changed };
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
