// The farm watch (AW-027, src/supervisor/farm-watch.mjs) against a real store in a synthetic data folder, with a
// recording transport and its own clock. Nothing is sent, no process is started and no scheduled task is touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { campaignStart } from '../../src/supervisor/api.mjs';
import * as watch from '../../src/supervisor/farm-watch.mjs';
import { Store } from '../../src/supervisor/store.mjs';
import { declaration, SQLITE } from './helpers.mjs';

const { ALARM_AFTER_MS, MAX_STARTS_AFTER_LOSS, WATCH_EVERY_MS, sendTest, watchOnce } = watch;
const skip = SQLITE ? false : 'node:sqlite requires Node >= 22.5';
const HOUR = 3_600_000;

function farm(t) {
  const root = mkdtempSync(join(tmpdir(), 'aiworks-watch-'));
  const dataDir = join(root, '.local', 'supervisor');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ ownerIntervention: { enabled: true, deliver: true } }));
  const db = join(dataDir, 'supervisor.db');
  let store = new Store(db);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  campaignStart(store, declaration({ campaignId: 'camp' }));
  const sent = [];
  const recording = { name: 'recording', live: true, dedup: 'none', send: async (item) => { sent.push(item); return { delivered: true, outcome: 'delivered' }; } };
  let transport = recording;
  let now = Date.parse('2026-12-07T19:00:00Z');
  const stop = join(dataDir, 'STOP');
  const check = () => watchOnce({ dataDir, now, transport, processAlive: (pid) => pid === 4242 });
  // A run as the supervisor records it: its row in `operations` when it starts, and a journal line when it ends.
  let runs = 0;
  const start = ({ task = 'T1', campaign = 'camp', executor = 'claude-cli' } = {}) => {
    const id = `run-${++runs}`;
    store.insert('operations', { id, campaign_id: campaign, task_id: task, kind: 'implement', seq: runs, idempotency_key: id, lease_generation: 1,
      state: 'dispatched', session_id: id, run_dir: 'synthetic', workspace: 'synthetic', packet: {}, packet_digest: 'synthetic', created_at: now, updated_at: now,
      executor_kind: executor });
    store.run("UPDATE tasks SET state = 'implementing', retry_at = NULL WHERE campaign_id = ? AND task_id = ?", campaign, task);
    return id;
  };
  // After a run that ended on the limit its task waits for the worker; the supervisor tries again in half an hour.
  const waitsFor = (task = 'T1', campaign = 'camp', retryIn = 31 * 60_000, error = 'quota: usage limit') => store.run(
    "UPDATE tasks SET state = 'pending', last_error = ?, retry_at = ? WHERE campaign_id = ? AND task_id = ?", error, now + retryIn, campaign, task);
  const settled = (task = 'T1', campaign = 'camp', state = 'pending') => store.run(
    'UPDATE tasks SET state = ?, last_error = NULL, retry_at = NULL WHERE campaign_id = ? AND task_id = ?', state, campaign, task);
  // `retryIn`: the worker said when its limit resets, so the run's outcome and the task carry that time (controller.mjs settle).
  const end = (id, cls, { retryIn = null } = {}) => {
    const op = store.get('SELECT campaign_id, task_id, executor_kind FROM operations WHERE id = ?', id);
    store.run("UPDATE operations SET state = 'finished', outcome = ?, updated_at = ? WHERE id = ?",
      JSON.stringify({ class: cls, ...(retryIn === null ? {} : { retryAt: now + retryIn }) }), now, id);
    store.journal(op.campaign_id, 'operation-finished', { op: id, executor: op.executor_kind, class: cls }, now);
    if (cls === 'quota') waitsFor(op.task_id, op.campaign_id, retryIn ?? undefined); else settled(op.task_id, op.campaign_id, cls === 'result' ? 'implemented' : 'pending');
  };
  return {
    dataDir, sent, stop, check, start, end, waitsFor, settled,
    get transport() { return transport; },
    use: (other) => { transport = other ?? recording; },
    /** One whole run, started and ended now. */
    ran: (cls, options) => end(start(options), cls, options),
    log: () => readFileSync(join(dataDir, 'farm-watch', 'watch.log'), 'utf8'),
    record: () => JSON.parse(readFileSync(join(dataDir, 'farm-watch', 'state.json'), 'utf8')),
    get store() { return store; },
    now: () => now,
    skip: (ms) => { now += ms; },
    kinds: () => sent.map((item) => item.message.kind),
    words: (item) => item.alert.lines.join(' '),
    // The supervisor as the store shows it: running renews the campaign's lease, stopped lets it end at `at`.
    running: () => store.run("INSERT OR REPLACE INTO leases (campaign_id, instance_id, generation, code_revision, acquired_at, expires_at) VALUES ('camp', 'supervisor', 1, 'rev', ?, ?)", now, now + 2 * HOUR),
    ended: (at) => store.run('UPDATE leases SET expires_at = ?', at),
    writeStop: () => { writeFileSync(stop, 'stop'); utimesSync(stop, now / 1000, now / 1000); },
    // A rebuild in progress as rebuild.mjs leaves it on disk: its state file and the maintenance lock of a live process.
    rebuilding: () => {
      mkdirSync(join(dataDir, 'rebuild'), { recursive: true });
      writeFileSync(join(dataDir, 'rebuild', 'state.json'), JSON.stringify({ id: 'r1', phase: 'stopped', paused: [] }));
      writeFileSync(join(dirname(dataDir), 'runtime-maintenance.lock'), JSON.stringify({ owner: 'aiworks rebuild', pid: 4242 }));
    },
    rebuilt: () => { rmSync(join(dataDir, 'rebuild'), { recursive: true, force: true }); rmSync(join(dirname(dataDir), 'runtime-maintenance.lock'), { force: true }); },
    /** Checks every WATCH_EVERY_MS for `ms`, as the task does. */
    async watch(ms, each = () => {}) {
      for (const end = now + ms; now < end;) { now += WATCH_EVERY_MS; each(); await check(); }
    },
    /** While `fn` runs the store cannot be opened: its file is away. */
    async unreadable(fn) {
      store.close();
      renameSync(db, `${db}.away`);
      try { await fn(); } finally { renameSync(`${db}.away`, db); store = new Store(db); }
    },
    /** A writer opens the store again, as the supervisor does at its start: every table of this version is there. */
    reopen() { store.close(); store = new Store(db); },
  };
}

test('a stopped farm is reported within the hour, reminded a few times a day and closed with how long it lasted; a normal rebuild says nothing', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  await f.watch(HOUR, f.running);
  assert.equal(f.sent.length, 0, 'a working farm sends nothing');

  // A normal rebuild: STOP for a quarter of an hour, then the supervisor runs again.
  f.writeStop(); f.rebuilding(); f.ended(f.now());
  await f.watch(20 * 60_000);
  rmSync(f.stop); f.rebuilt(); f.running();
  await f.watch(HOUR, f.running);
  assert.equal(f.sent.length, 0, 'a normal rebuild sends nothing');

  // A deploy that left STOP behind (the 90 hours of December 2026): told once, inside the first hour.
  const stoppedAt = f.now();
  f.writeStop(); f.ended(stoppedAt);
  await f.watch(HOUR);
  assert.deepEqual(f.sent.map((item) => item.message.kind), ['initial']);
  assert.equal(f.sent[0].message.class, 'B5');
  assert.ok(ALARM_AFTER_MS.stopped + 2 * WATCH_EVERY_MS < HOUR, 'the threshold and two checks fit in the first hour');
  // Still stopped a day later: reminders, a few a day at most.
  await f.watch(23 * HOUR);
  const reminders = f.sent.filter((item) => item.message.kind.startsWith('reminder-')).length;
  assert.ok(reminders >= 1 && reminders <= 4, `${reminders} reminders in a day`);
  // It runs again: one closing message, and then silence.
  rmSync(f.stop); f.running();
  await f.watch(HOUR, f.running);
  assert.deepEqual(f.sent.map((item) => item.message.kind).filter((kind) => !kind.startsWith('reminder-')), ['initial', 'resolved']);
  assert.equal(new Set(f.sent.map((item) => item.key)).size, f.sent.length, 'no message is sent twice');
  assert.ok(f.sent.at(-1).alert.lines.join(' ').includes('1 d'), 'the closing message says how long it lasted');

  // A supervisor that died without a STOP file is the same stop: its campaign's lease is not renewed.
  f.ended(f.now());
  const before = f.sent.length;
  await f.watch(HOUR);
  assert.deepEqual(f.sent.slice(before).map((item) => item.message.kind), ['initial']);
});

test('an exhausted AI usage limit is told once and ends only when a run of the same worker, started since, succeeds', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  f.ran('result');
  await f.watch(HOUR, f.running);
  // Runs end on the limit and the task waits for it; the supervisor retries every half hour, as it did for two days.
  f.ran('quota');
  let checks = 0;
  await f.watch(HOUR, () => { f.running(); if (++checks % 3 === 0) f.ran('quota'); });
  assert.deepEqual(f.sent.map((item) => [item.message.kind, item.message.class]), [['initial', 'B4']], 'one message for the whole farm, inside the first hour');
  assert.ok(ALARM_AFTER_MS.limit + 2 * WATCH_EVERY_MS < HOUR);
  assert.match(f.words(f.sent[0]), /limit of claude-cli has been used up for 20 min .*1 run ended on it/);

  // A retry is in flight at the moment of a check, so for that moment no task waits; it ends on the limit again.
  const retry = f.start();
  await f.watch(2 * WATCH_EVERY_MS, f.running);
  f.end(retry, 'quota');
  // Another worker still returns results meanwhile.
  f.ran('result', { task: 'T2', executor: 'codex-cli' });
  checks = 0;
  await f.watch(HOUR, () => { f.running(); if (++checks % 3 === 0) f.ran('quota'); });
  assert.deepEqual(f.kinds(), ['initial'], 'neither a retry in flight nor another worker\'s result ends it, and it is not told twice');

  // A run of the same worker that started since succeeds: that is the end.
  f.ran('result');
  await f.watch(2 * WATCH_EVERY_MS, f.running);
  assert.deepEqual(f.kinds(), ['initial', 'resolved']);
  assert.match(f.words(f.sent.at(-1)), /limit of claude-cli is back/);

  // The limit again; then the waiting task is withdrawn. No run succeeded, so an hour later the end is said in other words.
  f.ran('quota');
  await f.watch(HOUR, f.running);
  f.settled();
  await f.watch(30 * 60_000, f.running);
  assert.deepEqual(f.kinds(), ['initial', 'resolved', 'initial']);
  await f.watch(HOUR, f.running);
  assert.deepEqual(f.kinds(), ['initial', 'resolved', 'initial', 'resolved']);
  assert.match(f.words(f.sent.at(-1)), /Nothing waits/);

  // The operator's test message uses the same transport and switch, and leaves the watch's record alone.
  const before = f.sent.length;
  assert.equal((await sendTest({ dataDir: f.dataDir, now: f.now(), transport: f.transport })).outcome, 'delivered');
  assert.equal(f.sent.at(-1).alert.title, 'Notice: AIWorks farm');
  writeFileSync(join(f.dataDir, 'config.json'), JSON.stringify({ ownerIntervention: { enabled: true, deliver: false } }));
  assert.equal((await sendTest({ dataDir: f.dataDir, now: f.now(), transport: f.transport })).outcome, 'not-sent');
  assert.equal(f.sent.length, before + 1, 'nothing leaves while owner alerts are switched off');
});

test('the limit alarm is about the worker tasks wait for now and counts from their own runs, not from an old limit run', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  // Three weeks ago a run of another worker kind ended on its limit. Its task went on with the usual worker, and that
  // kind was not used again, so no result of it followed.
  f.ran('quota', { task: 'T2', executor: 'codex-cli' });
  f.ran('result', { task: 'T2' });
  f.skip(21 * 24 * HOUR);
  f.running();
  await f.watch(HOUR, f.running);
  assert.equal(f.sent.length, 0, 'nobody waits for that worker: its old limit run is no alarm');
  // Today a task waits for the worker in use.
  f.ran('quota');
  let checks = 0;
  await f.watch(HOUR, () => { f.running(); if (++checks % 3 === 0) f.ran('quota'); });
  assert.deepEqual(f.kinds(), ['initial']);
  assert.match(f.words(f.sent[0]), /limit of claude-cli has been used up for 20 min .*1 task of 1 project waits for it/);
  assert.doesNotMatch(f.words(f.sent[0]), /codex-cli|\d d\b/, 'neither the other worker nor a duration of weeks');

  // A task whose own limit run is weeks old and whose retry time passed long ago waits to be started, not for the limit:
  // only its next run can say whether the limit is still used up.
  const g = farm(t);
  g.running();
  g.ran('quota');
  g.skip(21 * 24 * HOUR);
  g.running();
  await g.watch(HOUR, g.running);
  assert.equal(g.sent.length, 0, 'no "used up for three weeks" from a task that was not tried again');
});

test('a fallback worker that fails leaves the task waiting for the first worker\'s limit, and a fallback that succeeds ends the wait', { skip }, async (t) => {
  // A chain of workers: the task's run ends on the first worker's limit, the supervisor falls back to the second.
  const chained = async (fallback) => {
    const f = farm(t);
    f.running();
    await f.watch(HOUR, f.running);
    const round = () => {
      f.ran('quota');
      f.ran(fallback, { executor: 'codex-cli' });
      // The second worker is not there either (or cannot log in): the task waits for a worker of its chain (controller.mjs settle).
      if (fallback !== 'result') f.waitsFor('T1', 'camp', 31 * 60_000, 'waiting for executor availability: usage limit');
    };
    round();
    let checks = 0;
    await f.watch(2 * HOUR, () => { f.running(); if (fallback !== 'result' && ++checks % 3 === 0) round(); });
    return f;
  };
  for (const failed of ['unavailable', 'auth']) {
    const f = await chained(failed);
    assert.deepEqual(f.sent.map((item) => [item.message.kind, item.message.class]), [['initial', 'B4']], `${failed}: the limit is told, inside the first hour`);
    assert.match(f.words(f.sent[0]), /limit of claude-cli has been used up for 20 min .*1 run ended on it/, failed);
  }
  // The second worker did the step: the task has gone on, and its limit run explains no wait.
  assert.deepEqual((await chained('result')).kinds(), []);
});

test('a limit\'s start is the start of the present wait: not a limit run from before a pause in which nobody tried the worker', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  await f.watch(HOUR, f.running);
  // The task ends on the limit; its campaign is paused at once and stays so for ten days. No run of the worker meanwhile.
  f.ran('quota');
  f.store.run("UPDATE campaigns SET control = 'paused' WHERE id = 'camp'");
  await f.watch(HOUR, f.running);
  f.skip(10 * 24 * HOUR);
  f.running();
  await f.watch(HOUR, f.running);
  assert.deepEqual(f.kinds(), [], 'a paused campaign waits for no limit');
  // Resumed, the same task ends on the same limit again. Nothing says that the limit lasted the ten days between.
  f.store.run("UPDATE campaigns SET control = 'registered' WHERE id = 'camp'");
  f.ran('quota');
  await f.watch(HOUR, f.running);
  assert.deepEqual(f.kinds(), ['initial']);
  assert.match(f.words(f.sent[0]), /limit of claude-cli has been used up for 20 min .*1 run ended on it/);
  assert.doesNotMatch(f.words(f.sent[0]), /\d d/);

  // A limit that says when it resets is one wait until then, however far that is: the retry comes when it said.
  const g = farm(t);
  g.running();
  await g.watch(HOUR, g.running);
  g.ran('quota', { retryIn: 48 * HOUR });
  await g.watch(HOUR, g.running);
  assert.deepEqual(g.kinds(), ['initial']);
  g.skip(47 * HOUR);
  g.running();
  g.ran('quota', { retryIn: 48 * HOUR });
  // The record is lost, so the alarm starts anew: its start is still the first run of the wait.
  rmSync(join(g.dataDir, 'farm-watch', 'state.json'));
  await g.watch(HOUR, g.running);
  assert.deepEqual(g.kinds(), ['initial', 'initial']);
  assert.match(g.words(g.sent[1]), /limit of claude-cli has been used up for 2 d \(.*2 runs ended on it/);

  // On a farm several tasks wait for one worker, and the supervisor tries it with one of them at a time: every 40
  // minutes here, each run saying to try again in 20. So one task's own runs are 80 minutes apart, long after its last
  // one said to try again, while the worker never went untried: it is one limit, and its start is its first run.
  const h = farm(t);
  h.running();
  await h.watch(HOUR, h.running);
  for (let run = 0; run < 6; run += 1) {
    // Before the last of them the record is lost, so the alarm starts anew and says the limit's start once more.
    if (run === 5) rmSync(join(h.dataDir, 'farm-watch', 'state.json'));
    h.ran('quota', { task: run % 2 ? 'T2' : 'T1', retryIn: 20 * 60_000 });
    h.waitsFor(run % 2 ? 'T1' : 'T2', 'camp', 20 * 60_000, 'waiting for executor availability: usage limit');
    await h.watch(40 * 60_000, h.running);
  }
  assert.deepEqual(h.kinds(), ['initial', 'initial']);
  assert.match(h.words(h.sent[0]), /limit of claude-cli has been used up for 20 min \(.*1 run ended on it/);
  assert.match(h.words(h.sent[1]), /limit of claude-cli has been used up for 3 h 40 min \(.*6 runs ended on it.*2 tasks of 1 project wait for it/);
});

test('a run that was in flight when the limit began neither delays the first message nor reads as the limit being back', { skip }, async (t) => {
  const f = farm(t);
  campaignStart(f.store, declaration({ campaignId: 'other', tasks: [{ id: 'T1', issue: 901, title: 'another task', deliverable: 'commit',
    goal: 'Produce another artifact.', dependsOn: [], acceptance: ['artifact exists'], references: ['AGENTS.md'] }] }));
  f.running();
  f.ran('result');
  await f.watch(HOUR, f.running);
  // Two long runs of other tasks are in flight when the first run ends on the limit.
  const first = f.start({ task: 'T2' });
  const second = f.start({ task: 'T1', campaign: 'other' });
  f.skip(5 * 60_000);
  f.ran('quota');
  // One of them returns its result ten minutes into the limit. It started before the limit began, so it proves nothing
  // about the limit since, and the first message leaves on time.
  let checks = 0;
  const each = () => { f.running(); checks += 1; if (checks === 1) f.end(first, 'result'); if (checks % 3 === 0) f.ran('quota'); };
  await f.watch(40 * 60_000, each);
  assert.deepEqual(f.kinds(), ['initial'], 'two checks and the threshold after the limit began, not after that result');
  assert.match(f.words(f.sent[0]), /used up for 20 min/);
  // The other returns its result after the owner was told: no "the limit is back", and no second alarm after it.
  f.end(second, 'result');
  await f.watch(HOUR, each);
  assert.deepEqual(f.kinds(), ['initial']);
  // A run that starts during the limit and succeeds after later runs ended on it: the limit was open when it started
  // and was hit again afterwards, so nothing is back.
  const during = f.start({ task: 'T2' });
  await f.watch(HOUR, each);
  f.end(during, 'result');
  await f.watch(HOUR, each);
  assert.deepEqual(f.kinds(), ['initial']);
  // A run that started after the last run that ended on the limit succeeds: now it is back.
  f.ran('result');
  await f.watch(2 * WATCH_EVERY_MS, f.running);
  assert.deepEqual(f.kinds(), ['initial', 'resolved']);
  assert.match(f.words(f.sent.at(-1)), /is back: a run started since has succeeded/);

  // The same when the worker's limit runs began earlier, with another task: a retry of that task was in flight when this
  // task's run ended on the limit, and its result afterwards does not hide that this task waits.
  const g = farm(t);
  g.running();
  g.ran('quota', { task: 'T2' });
  g.skip(31 * 60_000);
  const retry = g.start({ task: 'T2' });
  g.skip(5 * 60_000);
  g.ran('quota');
  g.skip(5 * 60_000);
  g.end(retry, 'result');
  let looks = 0;
  await g.watch(30 * 60_000, () => { g.running(); if (++looks % 3 === 0) g.ran('quota'); });
  assert.deepEqual(g.kinds(), ['initial'], 'the first message leaves on time');
  assert.match(g.words(g.sent[0]), /used up for 2\d min .*1 task of 1 project waits for it/);
});

test('a store that cannot be read is never taken for a recovery; one that stays unreadable is its own alarm', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  await f.watch(HOUR, f.running);
  // The supervisor died: the owner is told.
  f.ended(f.now());
  await f.watch(HOUR);
  assert.deepEqual(f.kinds(), ['initial']);

  // One check cannot open the store.
  await f.unreadable(() => f.watch(WATCH_EVERY_MS));
  await f.watch(2 * WATCH_EVERY_MS);
  assert.deepEqual(f.kinds(), ['initial'], 'one failed read says nothing: no end of the open episode and no new alarm');

  // It stays unreadable: one alarm of its own, and still no word that the farm runs again.
  await f.unreadable(() => f.watch(HOUR));
  assert.deepEqual(f.sent.map((item) => [item.message.kind, item.message.class]), [['initial', 'B5'], ['initial', 'B5']]);
  assert.match(f.words(f.sent[1]), /store/);
  assert.match(readFileSync(join(f.dataDir, 'farm-watch', 'watch.log'), 'utf8'), /store could not be read/);

  // It opens again: that alarm ends; the farm is still stopped and nothing says otherwise.
  await f.watch(2 * WATCH_EVERY_MS);
  assert.deepEqual(f.kinds(), ['initial', 'initial', 'resolved']);
  assert.match(f.words(f.sent.at(-1)), /can be read again/);
});

test('a failure of the watch itself is not told as an unreadable store', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  await f.watch(HOUR, f.running);
  // The store opens, but a question the watch asks does not fit it: a table of this version is not there.
  f.store.db.exec('DROP TABLE capacity');
  await f.watch(WATCH_EVERY_MS, f.running);
  assert.equal(f.sent.length, 0, 'one failed check says nothing');
  assert.match(f.log(), /the watch's own check failed \(not the store\): .*no such table: capacity/);
  assert.doesNotMatch(f.log(), /store could not be read/);
  await f.watch(HOUR, f.running);
  assert.deepEqual(f.sent.map((item) => [item.message.kind, item.message.class]), [['initial', 'B5']]);
  assert.match(f.words(f.sent[0]), /farm watch has not been able to check the farm for \d+ min .*its own check fails\. The store itself opens/);
  assert.doesNotMatch(f.words(f.sent[0]), /has not opened/);
  // A STOP file is still seen and told meanwhile, since it needs no question to the store.
  f.writeStop();
  await f.watch(HOUR);
  assert.deepEqual(f.kinds(), ['initial', 'initial']);
  assert.match(f.words(f.sent[1]), /STOP file is present/);
  rmSync(f.stop);
  // The watch is repaired: its alarm ends, and so does the stop.
  f.reopen(); f.running();
  await f.watch(2 * WATCH_EVERY_MS, f.running);
  assert.deepEqual(f.kinds().slice(2).sort(), ['resolved', 'resolved']);
  assert.ok(f.sent.slice(2).some((item) => /farm watch checks the farm again/.test(f.words(item))));

  // What counts as the store's own failure: SQLite's result code, extended codes included; a wrong statement does not.
  const sqlite = (errcode) => Object.assign(new Error('sqlite'), { code: 'ERR_SQLITE_ERROR', errcode });
  assert.deepEqual([11, 26, 14, 5, 522].map((code) => watch.storeFault(sqlite(code))), [true, true, true, true, true]);
  assert.deepEqual([watch.storeFault(sqlite(1)), watch.storeFault(sqlite(25)), watch.storeFault(new TypeError('x is not a function'))], [false, false, false]);
});

test('one failed check of the watch is not the start of a failure told days later, and its alarm ends at the first check that works', { skip }, async (t) => {
  const f = farm(t);
  const broken = (table, fn) => { f.store.db.exec(`ALTER TABLE ${table} RENAME TO ${table}_away`); return fn().finally(() => f.store.db.exec(`ALTER TABLE ${table}_away RENAME TO ${table}`)); };
  const aboutWatch = () => f.sent.filter((item) => /farm watch/.test(f.words(item))).map((item) => item.message.kind);
  f.running();
  await f.watch(HOUR, f.running);
  // One check fails, on a question that only a quiet farm reaches (nothing waits for a limit, the supervisor runs).
  await broken('capacity', () => f.watch(WATCH_EVERY_MS, f.running));
  assert.match(f.log(), /the watch's own check failed \(not the store\)/);
  // Then a limit holds for two days. Every check works, and tells the limit.
  f.ran('quota');
  let checks = 0;
  await f.watch(48 * HOUR, () => { f.running(); if (++checks % 3 === 0) f.ran('quota'); });
  assert.deepEqual(aboutWatch(), []);
  // One more failed check, on another question. Two single failures two days apart are not one failure of two days.
  await broken('leases', () => f.watch(WATCH_EVERY_MS));
  assert.deepEqual(aboutWatch(), [], 'nothing is said about the watch, and no duration is made up');
  assert.deepEqual(f.record().pending['watch-failing'].seen, 1, 'the second failure is a first sight again');

  // A failure that lasts is told, with its own length; it ends at the first check that works, also while the limit holds.
  f.running();
  await f.watch(WATCH_EVERY_MS, f.running);
  await broken('capacity', () => f.watch(HOUR, () => { f.running(); if (++checks % 3 === 0) f.ran('quota'); }));
  assert.deepEqual(aboutWatch(), ['initial']);
  assert.match(f.words(f.sent.at(-1)), /farm watch has not been able to check the farm for (30|40) min /);
  await f.watch(WATCH_EVERY_MS, f.running);
  assert.deepEqual(aboutWatch(), ['initial', 'resolved']);
  assert.match(f.words(f.sent.at(-1)), /farm watch checks the farm again/);
  assert.ok(f.record().episodes.limit, 'the limit is still open: it did not hide that the watch works again');
});

test('two looks a minute apart are one look, a broken record starts clean, and a running rebuild is not told to remove STOP', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  await f.watch(HOUR, f.running);
  // The computer was off for nine hours: the last lease ended long ago and the supervisor has not started yet.
  // The logon trigger and the ten-minute slot fall a minute apart.
  f.ended(f.now());
  f.skip(9 * HOUR);
  await f.check();
  f.skip(60_000);
  await f.check();
  assert.equal(f.sent.length, 0, 'no "stopped for 9 h" from two looks a minute apart');
  f.running();
  await f.watch(HOUR, f.running);
  assert.equal(f.sent.length, 0, 'the supervisor started: nothing to tell');

  // A record of the wrong shape is a missing one: the check goes on, and nothing bursts out.
  const record = join(f.dataDir, 'farm-watch', 'state.json');
  for (const broken of ['{"version":1,"outbox":"none"}', '[]', 'not json', '{"version":1,"outbox":[],"episodes":{"stopped":7},"pending":{}}']) {
    writeFileSync(record, broken);
    f.skip(WATCH_EVERY_MS); f.running();
    await f.check();
    assert.equal(JSON.parse(readFileSync(record, 'utf8')).version, 1);
  }
  assert.equal(f.sent.length, 0);
  // A check that fails leaves a line beside the record, since a scheduled task has no console.
  watch.logFailure(f.dataDir, new Error('boom'), f.now());
  const log = join(f.dataDir, 'farm-watch', 'watch.log');
  assert.match(readFileSync(log, 'utf8'), /boom/);
  writeFileSync(log, `${'x'.repeat(199)}\n`.repeat(3000));
  watch.logFailure(f.dataDir, new Error('again'), f.now());
  assert.ok(readFileSync(log, 'utf8').length < 300_000 && /again/.test(readFileSync(log, 'utf8')), 'the log is bounded');

  // A rebuild that holds STOP for an hour while it runs: the owner is told, and not told to remove STOP under it.
  f.writeStop(); f.rebuilding(); f.ended(f.now());
  await f.watch(HOUR);
  assert.deepEqual(f.kinds(), ['initial']);
  assert.match(f.words(f.sent[0]), /rebuild is running/);
  assert.doesNotMatch(f.words(f.sent[0]), /remove the STOP/);

  // A rebuild left unfinished behind STOP: the way out is the same command, and STOP stays for it.
  const g = farm(t);
  g.writeStop(); g.ended(g.now());
  mkdirSync(join(g.dataDir, 'rebuild'), { recursive: true });
  writeFileSync(join(g.dataDir, 'rebuild', 'state.json'), JSON.stringify({ id: 'r2', phase: 'backed-up', paused: [] }));
  await g.watch(HOUR);
  assert.deepEqual(g.kinds(), ['initial']);
  assert.match(g.words(g.sent[0]), /rebuild stopped after its step 'backed-up' .*Next: run npm run rebuild again.*Leave the STOP file where it is/);
  assert.doesNotMatch(g.words(g.sent[0]), /remove the STOP/);
});

test('a failed send is tried again and written down with its reason, and one that may have arrived is not sent twice', { skip }, async (t) => {
  // A transport that cannot reach its provider twice, then delivers; nothing is sent for real.
  const f = farm(t);
  const answers = [{ delivered: false, outcome: 'retry', receipt: 'Telegram could not be reached (ENOTFOUND); nothing was sent' },
    { delivered: false, outcome: 'retry', receipt: 'the secret store could not be read; nothing was sent' },
    { delivered: true, outcome: 'delivered', receipt: 'Telegram accepted message 7' }];
  let tries = 0;
  f.use({ name: 'flaky', live: true, dedup: 'none', send: async () => { tries += 1; return answers.shift(); } });
  f.writeStop(); f.ended(f.now());
  await f.watch(HOUR);
  assert.equal(tries, 3, 'tried again at the next checks until it arrived, and not once more');
  assert.match(f.log(), /farm:stopped:\d+:initial not delivered, attempt 1 of 5: Telegram could not be reached \(ENOTFOUND\); nothing was sent\. It is tried again at the next check/);
  assert.match(f.log(), /farm:stopped:\d+:initial not delivered, attempt 2 of 5: the secret store could not be read; nothing was sent/);
  assert.match(f.log(), /farm:stopped:\d+:initial delivered: Telegram accepted message 7/);
  assert.deepEqual(f.record().outbox.map((item) => [item.kind, item.state, item.attempts, item.note]), [['initial', 'delivered', 3, 'Telegram accepted message 7']]);
  // A request that may have reached the provider is never sent twice, and the log says so.
  const u = farm(t);
  let thrown = 0;
  u.use({ name: 'silent', live: true, dedup: 'none', send: async () => { thrown += 1; throw new Error('socket hang up'); } });
  u.writeStop(); u.ended(u.now());
  await u.watch(HOUR);
  assert.equal(thrown, 1);
  assert.match(u.log(), /farm:stopped:\d+:initial may have arrived: socket hang up/);
});

test('a record that is lost again and again does not repeat the same alarm without end', { skip }, async (t) => {
  // The record is lost every hour (deleted, or not readable): the log still knows what went out.
  const c = farm(t);
  c.writeStop(); c.ended(c.now());
  await c.watch(HOUR);
  for (let lost = 0; lost < 5; lost += 1) {
    rmSync(join(c.dataDir, 'farm-watch', 'state.json'));
    await c.watch(HOUR);
  }
  assert.equal(c.kinds().filter((kind) => kind === 'initial').length, MAX_STARTS_AFTER_LOSS, 'one per loss at first, then no more');
  assert.match(c.log(), /farm:stopped:\d+:initial held-back: the watch's record was lost and this alarm already went out 3 times in the last 24 hours/);
  // The owner was told, so with a record that stays the reminder and the end are still said.
  await c.watch(6 * HOUR);
  assert.equal(c.kinds().at(-1), 'reminder-1');
  rmSync(c.stop); c.running();
  await c.watch(2 * WATCH_EVERY_MS, c.running);
  assert.equal(c.kinds().at(-1), 'resolved');
  // That end is in the log. A stop that begins after it is a new outage: it is told, lost record or not.
  rmSync(join(c.dataDir, 'farm-watch', 'state.json'));
  await c.watch(HOUR, c.running);
  c.writeStop(); c.ended(c.now());
  await c.watch(HOUR);
  assert.equal(c.kinds().at(-1), 'initial', c.log().split('\n').filter(Boolean).at(-1));
  assert.equal(c.kinds().filter((kind) => kind === 'initial').length, MAX_STARTS_AFTER_LOSS + 1);

  // Three real stops in a day, each told and ended; the record is lost once; a fourth stop is told like the first.
  const d = farm(t);
  d.running();
  for (let stops = 0; stops < 3; stops += 1) {
    d.writeStop(); d.ended(d.now());
    await d.watch(HOUR);
    rmSync(d.stop); d.running();
    await d.watch(2 * HOUR, d.running);
  }
  assert.deepEqual(d.kinds(), ['initial', 'resolved', 'initial', 'resolved', 'initial', 'resolved']);
  rmSync(join(d.dataDir, 'farm-watch', 'state.json'));
  await d.watch(HOUR, d.running);
  d.writeStop(); d.ended(d.now());
  await d.watch(HOUR);
  assert.equal(d.kinds().at(-1), 'initial', 'the fourth outage is told within the hour');
  assert.match(d.words(d.sent.at(-1)), /farm has been stopped for 30 min /);
  assert.doesNotMatch(d.log(), /held-back/);
});

test('a record that cannot be written sends nothing and says so where the operator finds it', { skip }, async (t) => {
  const w = farm(t);
  w.writeStop(); w.ended(w.now());
  mkdirSync(join(w.dataDir, 'farm-watch', 'state.json'), { recursive: true });
  await assert.rejects(w.check(), (error) => error.code === 'WATCH_RECORD_NOT_WRITTEN' && /record cannot be written .*nothing is sent/.test(error.message));
  assert.equal(w.sent.length, 0);
  const script = fileURLToPath(new URL('../../scripts/supervisor/farm-watch.mjs', import.meta.url));
  const run = (dataDir) => spawnSync(process.execPath, ['--no-warnings', script, '--data', dataDir], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  // The synthetic folder names no transport, so this run can send nothing either.
  assert.equal(run(w.dataDir).status, 1);
  assert.match(w.log(), /the check failed: the watch's record cannot be written/);
  assert.deepEqual(readdirSync(join(w.dataDir, 'farm-watch')).sort(), ['state.json', 'watch.log'], 'no temporary file is left behind by a failed write');
  // Even its folder cannot be written: the line goes beside it.
  const n = farm(t);
  writeFileSync(join(n.dataDir, 'farm-watch'), 'not a folder');
  assert.equal(run(n.dataDir).status, 1);
  assert.match(readFileSync(join(n.dataDir, 'farm-watch.log'), 'utf8'), /the check failed: the watch's record cannot be written/);
});
