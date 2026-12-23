#!/usr/bin/env node
// One check of the farm watch (AW-027, src/supervisor/farm-watch.mjs). The task 'AIWorks Watch'
// (install-watch-task.ps1) runs it every 10 minutes; it tells the owner when the farm is not working.
// Usage: node scripts/supervisor/farm-watch.mjs --data <dir> [--dry-run | --test]
// --dry-run prints the condition it finds and whether a message could leave; it neither writes nor sends anything.
// --test sends the owner one test message through the alert transport and prints how it went; it checks nothing.
// The task has no console: a check that fails leaves its reason in <dir>/farm-watch/watch.log, or in
// <dir>/farm-watch.log when that folder cannot be written.
import { resolve } from 'node:path';
import { logFailure, sendTest, watchOnce } from '../../src/supervisor/farm-watch.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--data');
const dataDir = at >= 0 ? args[at + 1] : process.env.AIWORKS_DATA;
if (!dataDir) {
  console.error('Usage: node scripts/supervisor/farm-watch.mjs --data <dir> [--dry-run | --test]');
  process.exit(2);
}
try {
  const result = args.includes('--test') ? await sendTest({ dataDir: resolve(dataDir) })
    : await watchOnce({ dataDir: resolve(dataDir), dryRun: args.includes('--dry-run') });
  console.log(JSON.stringify(result));
  if (args.includes('--test') && result.outcome !== 'delivered') process.exitCode = 1;
} catch (error) {
  console.error(`farm watch failed: ${error.message}`);
  if (!args.includes('--dry-run')) logFailure(resolve(dataDir), error);
  process.exitCode = 1;
}
