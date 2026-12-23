#!/usr/bin/env node
// One check of the farm watch (AW-027, src/supervisor/farm-watch.mjs). The task 'AIWorks Watch'
// (install-watch-task.ps1) runs it every 10 minutes; it tells the owner when the farm is not working.
// Usage: node scripts/supervisor/farm-watch.mjs --data <dir> [--dry-run]
// --dry-run prints the condition it finds and neither writes nor sends anything.
import { resolve } from 'node:path';
import { watchOnce } from '../../src/supervisor/farm-watch.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--data');
const dataDir = at >= 0 ? args[at + 1] : process.env.AIWORKS_DATA;
if (!dataDir) {
  console.error('Usage: node scripts/supervisor/farm-watch.mjs --data <dir> [--dry-run]');
  process.exit(2);
}
try {
  const result = await watchOnce({ dataDir: resolve(dataDir), dryRun: args.includes('--dry-run'), log: (line) => console.error(line) });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(`farm watch failed: ${error.message}`);
  process.exitCode = 1;
}
