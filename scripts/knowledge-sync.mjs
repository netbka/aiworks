#!/usr/bin/env node
// One shared-knowledge sync now (src/dashboard/shared-knowledge.mjs; docs/SUPERVISOR.md, "Shared knowledge"): adds the
// owner's facts other computers wrote and sends this computer's. The dashboard does the same when Knowledge is read or a
// fact is saved; this is for the first sync after the setting is added.
//   node scripts/knowledge-sync.mjs --data <data directory>
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { syncSharedKnowledge } from '../src/dashboard/shared-knowledge.mjs';

const at = process.argv.indexOf('--data');
const dataDir = at > 0 ? process.argv[at + 1] : null;
if (!dataDir) { console.error('usage: node scripts/knowledge-sync.mjs --data <data directory>'); process.exit(2); }
let config = {};
try { config = JSON.parse(readFileSync(join(resolve(dataDir), 'config.json'), 'utf8')); } catch { /* reported as off */ }
const result = await syncSharedKnowledge(resolve(dataDir), { config });
console.log(JSON.stringify(result));
process.exit(result.state === 'failed' ? 1 : 0);
