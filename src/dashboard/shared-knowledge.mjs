// Shared knowledge between farms (docs/SUPERVISOR.md, "Shared knowledge"). When the operator runs AIWorks on more than one
// computer for the same projects, the owner's facts (Knowledge, `project_facts`) are kept in one branch of a private Git
// repository the operator names, so every computer shows the same facts and keeps writing to the same place.
//
// - Off unless `config.json` has `sharedKnowledge: { checkout, branch }`: `checkout` is a plain clone the operator made
//   for this alone (never the governance checkout, which AIWorks only reads), already on `branch`.
// - One file per version of one fact: `knowledge/<project key>/<fact id>.v<version>.json`. Rows are append-only here as in
//   the table, so two computers never write the same file with different words, and a merge never conflicts on content.
// - A sync fetches the branch, merges it (a merge commit when both sides moved; never a rebase or a force push), adds the
//   rows this computer lacks, writes the rows the branch lacks, commits them and pushes. A push refused because the branch
//   moved is merged and pushed once more; anything else stays local and goes out with the next sync.
// - An imported row passes the same checks a fact passes when the owner writes it (one line, at most 400 characters, no
//   credential, the project limit). A row whose fact and version already exist with another request is a conflict: it is
//   counted and left out, never written over. Facts stay what they were: read by the owner's Knowledge page only, never
//   given to workers, never changing a plan, a declaration or its authority.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { Store } from '../supervisor/store.mjs';
import { factsKey, MAX_FACT, MAX_FACTS } from '../supervisor/knowledge.mjs';
import { containsSecret } from '../supervisor/coordinator.mjs';
import { containsKnownSecretValue } from '../shared/credential-metadata.mjs';

export const SHARED_DIR = 'knowledge';
export const PULL_FRESH_MS = 5 * 60_000;
const GIT_TIMEOUT_MS = 60_000;
const MAX_FILE_BYTES = 8 * 1024;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const FACT_ID = /^[\w-]{1,80}$/;
const REQUEST = /^[\w-]{8,80}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FILE = /^([\w-]{1,80})\.v([1-9]\d{0,5})\.json$/;

/** The operator's setting, or null when shared knowledge is off or the setting is not usable. */
export function sharedKnowledgeSettings(config) {
  const value = config?.sharedKnowledge;
  if (!value || typeof value !== 'object') return null;
  const { checkout, branch } = value;
  if (typeof checkout !== 'string' || !checkout || typeof branch !== 'string' || !BRANCH.test(branch) || branch.includes('..')) return null;
  return { checkout, branch };
}

const git = (command, checkout, args) => new Promise((resolve) => {
  const [file, ...prefix] = command;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  execFile(file, [...prefix, '-c', 'core.fsmonitor=false', '-C', checkout, ...args], { encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }));
});

const unsafe = (text) => containsSecret(text) || containsKnownSecretValue(text);
const fileOf = (root, row) => join(root, SHARED_DIR, ...row.project.split('/'), `${row.fact_id}.v${row.version}.json`);
const toFile = (row) => `${JSON.stringify({ project: row.project, factId: row.fact_id, version: row.version, text: row.text, state: row.state,
  basis: row.basis ?? null, digest: row.digest, requestId: row.request_id, createdAt: row.created_at }, null, 2)}\n`;

/** A row read from a file, checked as strictly as a fact the owner writes; null when it does not pass. */
export function rowOfFile(path, root) {
  const parts = relative(join(root, SHARED_DIR), path).split(sep);
  const name = FILE.exec(parts.at(-1) ?? '');
  if (!name || statSync(path).size > MAX_FILE_BYTES) return null;
  let value;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
  const project = factsKey(value?.project);
  if (!project || project !== parts.slice(0, -1).join('/') || value.factId !== name[1] || value.version !== Number(name[2])) return null;
  const text = typeof value.text === 'string' ? value.text : '';
  if (!text || text.length > MAX_FACT || text !== text.replace(/\s+/g, ' ').trim() || /[\u0000-\u001f\u007f]/.test(text) || unsafe(text)) return null;
  if (!['active', 'retired'].includes(value.state) || !FACT_ID.test(value.factId) || !DIGEST.test(value.digest ?? '') || !REQUEST.test(value.requestId ?? '') ||
      !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) return null;
  const basis = value.basis ?? null;
  if (basis !== null && (typeof basis !== 'object' || Array.isArray(basis) || JSON.stringify(basis).length > 4096 || unsafe(JSON.stringify(basis)))) return null;
  return { project, fact_id: value.factId, version: value.version, text, state: value.state, basis, digest: value.digest,
    request_id: value.requestId.toLowerCase(), created_at: value.createdAt };
}

function filesUnder(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : entry.isFile() ? [path] : [];
  });
}

/**
 * Adds the branch's rows this store lacks and writes the store's rows the branch lacks. Synchronous, in one transaction;
 * Git is not touched here. Returns { imported, exported: [paths], conflicts, refused }.
 */
export function exchangeRows(store, root, now = Date.now()) {
  const result = { imported: 0, exported: [], conflicts: 0, refused: 0 };
  const rows = [];
  for (const path of filesUnder(join(root, SHARED_DIR))) {
    const row = rowOfFile(path, root);
    if (row) rows.push(row); else result.refused += 1;
  }
  rows.sort((a, b) => a.version - b.version || a.created_at - b.created_at);
  store.tx(() => {
    for (const row of rows) {
      const same = store.get('SELECT request_id FROM project_facts WHERE project = ? AND fact_id = ? AND version = ?', row.project, row.fact_id, row.version);
      if (same) { if (same.request_id !== row.request_id) result.conflicts += 1; continue; }
      if (store.get('SELECT 1 AS found FROM project_facts WHERE request_id = ?', row.request_id)) { result.conflicts += 1; continue; }
      const known = store.get('SELECT 1 AS found FROM project_facts WHERE project = ? AND fact_id = ?', row.project, row.fact_id);
      if (!known && store.get('SELECT COUNT(DISTINCT fact_id) AS n FROM project_facts WHERE project = ?', row.project).n >= MAX_FACTS) { result.refused += 1; continue; }
      store.run('INSERT INTO project_facts (project, fact_id, version, text, state, basis, digest, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        row.project, row.fact_id, row.version, row.text, row.state, row.basis === null ? null : JSON.stringify(row.basis), row.digest, row.request_id, row.created_at);
      result.imported += 1;
    }
    if (result.imported || result.conflicts) store.journal(null, 'project-facts-imported', { imported: result.imported, conflicts: result.conflicts }, now);
  });
  for (const row of store.all('SELECT * FROM project_facts ORDER BY project, fact_id, version')) {
    const path = fileOf(root, row);
    if (existsSync(path)) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, toFile(row), { flag: 'wx' });
    result.exported.push(path);
  }
  return result;
}

/**
 * One sync of the data directory's facts with the shared branch. Never throws: { state: 'off' | 'ok' | 'failed', reason?,
 * imported, exported, conflicts, refused, pushed, at }. Git is the configured `commands.git`, or `gitCommand` when given.
 */
export async function syncSharedKnowledge(dataDir, { config, gitCommand = null, now = Date.now } = {}) {
  const settings = sharedKnowledgeSettings(config);
  const command = gitCommand ?? (Array.isArray(config?.commands?.git) && config.commands.git.length && config.commands.git.every((part) => typeof part === 'string') ? config.commands.git : ['git']);
  const at = now();
  const out = (state, extra = {}) => ({ state, at, imported: 0, exported: 0, conflicts: 0, refused: 0, pushed: false, ...extra });
  if (!settings) return out('off');
  const { checkout, branch } = settings, run = (...args) => git(command, checkout, args);
  if (!existsSync(join(checkout, '.git'))) return out('failed', { reason: 'not-a-checkout' });
  const head = await run('symbolic-ref', '--quiet', '--short', 'HEAD');
  if (!head.ok || head.stdout.trim() !== branch) return out('failed', { reason: 'wrong-branch' });
  const dirty = await run('status', '--porcelain', '--untracked-files=all');
  if (!dirty.ok || dirty.stdout.split('\n').some((line) => line.trim() && !line.slice(3).startsWith(`${SHARED_DIR}/`))) return out('failed', { reason: 'checkout-changed' });

  const pull = async () => {
    const fetched = await run('fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    if (!fetched.ok) return /couldn't find remote ref/i.test(fetched.stderr) ? 'none' : 'fetch';
    // Two computers that wrote the same version of one fact between syncs: the branch's file wins, this computer's row
    // stays in its own store and the branch's row is counted as a conflict on import.
    const merged = await run('merge', '--quiet', '--no-edit', '-X', 'theirs', `origin/${branch}`);
    if (merged.ok) return 'ok';
    await run('merge', '--abort');
    return 'merge';
  };
  const pulled = await pull();
  if (pulled === 'fetch' || pulled === 'merge') return out('failed', { reason: pulled });

  let exchanged;
  const store = new Store(join(dataDir, 'supervisor.db'));
  try { exchanged = exchangeRows(store, checkout, at); } catch { return out('failed', { reason: 'store' }); } finally { store.close(); }
  const counts = { imported: exchanged.imported, exported: exchanged.exported.length, conflicts: exchanged.conflicts, refused: exchanged.refused };
  // The rows written now, and any a sync before this one wrote but could not commit; a file that is not a valid row is
  // never committed.
  const untracked = await run('ls-files', '-z', '--others', '--exclude-standard', '--', SHARED_DIR);
  if (!untracked.ok) return out('failed', { reason: 'commit', ...counts });
  const valid = untracked.stdout.split(' ').filter(Boolean).filter((name) => rowOfFile(join(checkout, ...name.split('/')), checkout));
  if (valid.length && !(await run('add', '--', ...valid)).ok) return out('failed', { reason: 'commit', ...counts });
  if (!(await run('diff', '--cached', '--quiet')).ok && !(await run('commit', '--quiet', '-m', 'Knowledge: owner facts')).ok) return out('failed', { reason: 'commit', ...counts });
  const ahead = await run('rev-list', '--count', pulled === 'none' ? 'HEAD' : `origin/${branch}..HEAD`);
  if (!ahead.ok || Number(ahead.stdout.trim()) === 0) return out('ok', counts);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if ((await run('push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`)).ok) return out('ok', { ...counts, pushed: true });
    const again = await pull();
    if (again !== 'ok') break;
  }
  return out('failed', { reason: 'push', ...counts });
}

/** One sync at a time per process; a read syncs when the last one is older than PULL_FRESH_MS, a save always. */
export function sharedKnowledgeSync(options = {}) {
  let running = null, last = null;
  const sync = async (dataDir, config, { force = false } = {}) => {
    if (!sharedKnowledgeSettings(config)) return null;
    // A save during a sync syncs again after it, so the new row is not left for a later read.
    if (running) return force ? running.then(() => sync(dataDir, config, { force: true })) : running;
    if (!force && last && Date.now() - last.at < PULL_FRESH_MS) return last;
    running = syncSharedKnowledge(dataDir, { ...options, config }).then((result) => { last = result; return result; }).finally(() => { running = null; });
    return running;
  };
  return sync;
}
