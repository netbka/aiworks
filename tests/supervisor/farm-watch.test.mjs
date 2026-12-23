// The farm watch (AW-027, src/supervisor/farm-watch.mjs) against a real store in a synthetic data folder, with a
// recording transport and its own clock. Nothing is sent, no process is started and no scheduled task is touched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { campaignStart } from '../../src/supervisor/api.mjs';
import { ALARM_AFTER_MS, WATCH_EVERY_MS, sendTest, watchOnce } from '../../src/supervisor/farm-watch.mjs';
import { Store } from '../../src/supervisor/store.mjs';
import { declaration, SQLITE } from './helpers.mjs';

const skip = SQLITE ? false : 'node:sqlite requires Node >= 22.5';
const HOUR = 3_600_000;

function farm(t) {
  const root = mkdtempSync(join(tmpdir(), 'aiworks-watch-'));
  const dataDir = join(root, '.local', 'supervisor');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ ownerIntervention: { enabled: true, deliver: true } }));
  const store = new Store(join(dataDir, 'supervisor.db'));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  campaignStart(store, declaration({ campaignId: 'camp' }));
  const sent = [];
  const transport = { name: 'recording', live: true, dedup: 'none', send: async (item) => { sent.push(item); return { delivered: true, outcome: 'delivered' }; } };
  let now = Date.parse('2026-12-07T19:00:00Z');
  const stop = join(dataDir, 'STOP');
  return {
    dataDir, store, sent, stop,
    now: () => now,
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
      for (const end = now + ms; now < end;) { now += WATCH_EVERY_MS; each(); await watchOnce({ dataDir, now, transport, processAlive: (pid) => pid === 4242 }); }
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

test('an exhausted AI usage limit is reported once from the journal and closed by the first run that succeeds', { skip }, async (t) => {
  const f = farm(t);
  f.running();
  const finished = (cls) => f.store.journal('camp', 'operation-finished', { op: `op-${f.now()}`, class: cls }, f.now());
  finished('result');
  await f.watch(HOUR, f.running);
  // Runs end on the limit and the task waits for it; the supervisor retries every half hour, as it did for two days.
  f.store.run("UPDATE tasks SET last_error = 'quota: usage limit', retry_at = ? WHERE campaign_id = 'camp' AND task_id = 'T1'", f.now() + 31 * 60_000);
  finished('quota');
  let checks = 0;
  await f.watch(HOUR, () => { f.running(); if (++checks % 3 === 0) finished('quota'); });
  assert.deepEqual(f.sent.map((item) => [item.message.kind, item.message.class]), [['initial', 'B4']], 'one message for the whole farm, inside the first hour');
  finished('result');
  await f.watch(HOUR, f.running);
  assert.deepEqual(f.sent.map((item) => item.message.kind), ['initial', 'resolved']);

  // The operator's test message uses the same transport and switch, and leaves the watch's record alone.
  const transport = { live: true, dedup: 'none', send: async (item) => { f.sent.push(item); return { delivered: true, outcome: 'delivered' }; } };
  assert.equal((await sendTest({ dataDir: f.dataDir, now: f.now(), transport })).outcome, 'delivered');
  assert.equal(f.sent.at(-1).alert.title, 'Notice: AIWorks farm');
  writeFileSync(join(f.dataDir, 'config.json'), JSON.stringify({ ownerIntervention: { enabled: true, deliver: false } }));
  assert.equal((await sendTest({ dataDir: f.dataDir, now: f.now(), transport })).outcome, 'not-sent');
  assert.equal(f.sent.length, 3, 'nothing leaves while owner alerts are switched off');
});
