// The farm watch (AW-027, src/supervisor/farm-watch.mjs) against a real store in a synthetic data folder, with a
// recording transport and its own clock. Nothing is sent, no process is started and no scheduled task is touched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { campaignStart } from '../../src/supervisor/api.mjs';
import * as watch from '../../src/supervisor/farm-watch.mjs';
import { Store } from '../../src/supervisor/store.mjs';
import { declaration, SQLITE } from './helpers.mjs';

const { ALARM_AFTER_MS, WATCH_EVERY_MS, sendTest, watchOnce } = watch;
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
  const transport = { name: 'recording', live: true, dedup: 'none', send: async (item) => { sent.push(item); return { delivered: true, outcome: 'delivered' }; } };
  let now = Date.parse('2026-12-07T19:00:00Z');
  const stop = join(dataDir, 'STOP');
  const check = () => watchOnce({ dataDir, now, transport, processAlive: (pid) => pid === 4242 });
  return {
    dataDir, sent, stop, transport, check,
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

test('an exhausted AI usage limit is told once and ends only when a run of the same worker succeeds', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  let runs = 0;
  const finished = (cls, executor = 'claude-cli') => f.store.journal('camp', 'operation-finished', { op: `op-${++runs}`, executor, class: cls }, f.now());
  const waits = () => f.store.run("UPDATE tasks SET state = 'pending', last_error = 'quota: usage limit', retry_at = ? WHERE campaign_id = 'camp' AND task_id = 'T1'", f.now() + 31 * 60_000);
  const waitsNoMore = (state = 'pending') => f.store.run("UPDATE tasks SET state = ?, last_error = NULL, retry_at = NULL WHERE campaign_id = 'camp' AND task_id = 'T1'", state);
  finished('result');
  await f.watch(HOUR, f.running);
  // Runs end on the limit and the task waits for it; the supervisor retries every half hour, as it did for two days.
  waits(); finished('quota');
  let checks = 0;
  await f.watch(HOUR, () => { f.running(); if (++checks % 3 === 0) finished('quota'); });
  assert.deepEqual(f.sent.map((item) => [item.message.kind, item.message.class]), [['initial', 'B4']], 'one message for the whole farm, inside the first hour');
  assert.ok(ALARM_AFTER_MS.limit + 2 * WATCH_EVERY_MS < HOUR);

  // A retry is in flight at the moment of a check, so for that moment no task waits; it ends on the limit again.
  waitsNoMore('implementing');
  f.store.insert('operations', { id: 'retry', campaign_id: 'camp', task_id: 'T1', kind: 'implement', seq: 1, idempotency_key: 'retry', lease_generation: 1,
    state: 'dispatched', session_id: 'retry', run_dir: 'synthetic', workspace: 'synthetic', packet: {}, packet_digest: 'synthetic', created_at: f.now(), updated_at: f.now() });
  await f.watch(2 * WATCH_EVERY_MS, f.running);
  f.store.run("UPDATE operations SET state = 'finished' WHERE id = 'retry'");
  waits(); finished('quota');
  // Another worker still returns results meanwhile.
  finished('result', 'codex-cli');
  await f.watch(HOUR, f.running);
  assert.deepEqual(f.kinds(), ['initial'], 'neither a retry in flight nor another worker\'s result ends it, and it is not told twice');

  // A run of the same worker succeeds: that is the end.
  waitsNoMore();
  finished('result');
  await f.watch(2 * WATCH_EVERY_MS, f.running);
  assert.deepEqual(f.kinds(), ['initial', 'resolved']);
  assert.match(f.words(f.sent.at(-1)), /is back/);

  // The limit again; then the waiting task is withdrawn. No run succeeded, so an hour later the end is said in other words.
  waits(); finished('quota');
  await f.watch(HOUR, f.running);
  waitsNoMore();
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
});
