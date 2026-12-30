// Both the CLI and the protected dashboard use these local operator commands.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { tokenStoreFrom } from '../token-store.mjs';
import { projectKey } from '../project-settings.mjs';
import { Store } from '../store.mjs';
import { goalControls } from '../../dashboard/supervisor.mjs';

class Refusal extends Error {}
function check(ok, reason = 'Invalid portal command or parameters.') {
  if (!ok) throw new Refusal(reason);
}

export function openPortal(dir) {
  const db = new DatabaseSync(join(dir, 'portal.db'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS link (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts (
      farm TEXT, id TEXT, digest TEXT, person TEXT, project TEXT, kind TEXT, at TEXT, request TEXT, reason TEXT,
      PRIMARY KEY(farm,id));`);
  return db;
}

export const pairing = db => JSON.parse(db.prepare('SELECT data FROM link').get()?.data ?? 'null');
function save(db, value) {
  db.prepare('INSERT OR REPLACE INTO link VALUES(1,?)').run(JSON.stringify(value));
}

function origin(value) {
  check(typeof value === 'string' && /^https:\/\/[a-z0-9.\[\]:-]+\/?$/i.test(value), 'Use an HTTPS origin without a path.');
  return new URL(value).origin;
}
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const label = name => typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(name) && name.trim() === name;

async function pair(db, dir, keys, args) {
  check(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'Certificate verification must be enabled.');
  const portal = origin(args.portal);
  checkOrigin(dir, portal);
  const name = args.name ?? 'Farm ' + randomUUID().slice(0, 8);
  check(label(name), 'Choose a short public farm name.');
  const code = (args.code ?? readFileSync(0, 'utf8')).trim().replaceAll('-', '').toUpperCase();
  check(/^[0-9A-HJKMNP-TV-Z]{16}$/.test(code), 'Invalid pairing code.');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const ref = 'aiworks-farm:' + randomUUID();
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  let reply;
  try {
    const response = await fetch(portal + '/api/farm/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      signal: AbortSignal.timeout(10000), body: JSON.stringify({ code, publicKey: pem, name }),
    });
    if ([400, 410].includes(response.status)) throw new Refusal('Pairing refused. Check for an invalid, expired or used code.');
    check(response.status === 201, 'Pairing refused. Check the portal before trying again.');
    const chunks = [];
    let size = 0;
    for await (const part of response.body) {
      if ((size += part.length) > 4096) throw new Error();
      chunks.push(part);
    }
    reply = JSON.parse(Buffer.concat(chunks));
    if (!uuid(reply?.farmId) || reply.status !== 'pending') throw new Error();
    keys.set(ref, privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'));
    save(db, { portal, name, farmId: reply.farmId, ref, approved: false, projects: [] });
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal('Pairing outcome unknown. Check and revoke any pending farm in the portal before retrying.');
  }
}

export function pinnedOrigin(dir) {
  let value;
  try { value = readFileSync(join(dir, 'portal-origin.txt'), 'utf8').trim(); }
  catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new Refusal('Cannot read the pinned Portal address.');
  }
  return origin(value);
}

export function checkOrigin(dir, portal) {
  const pinned = pinnedOrigin(dir);
  check(!pinned || pinned === portal, 'The Portal address changed. Check the installation and pair again.');
}

function configure(db, dir, link, action, args, dashboard) {
  const key = projectKey(args.project);
  check(key && link.approved, 'Approve the pairing and specify a project.');
  const project = link.projects.find(p => p.key === key);
  if (action === 'share') {
    check(!project && label(args.name) && link.projects.length < 500, 'Choose an unshared project and a public display name.');
    if (dashboard) check(dashboard.projects().includes(key), 'Choose a configured project or an active goal.');
    else {
      const store = new Store(join(dir, 'supervisor.db'), { readOnly: true });
      try { check(goalControls(store).some(g => projectKey(g.project) === key), 'No active or paused goal in this project.'); }
      finally { store.close(); }
    }
    const visibility = args.visibility ?? 'counters';
    check(['counters', 'titles'].includes(visibility));
    link.projects.push({ key, projectId: randomUUID(), name: args.name, visibility, permissions: [] });
  } else {
    check(project, 'Project is not shared.');
    if (action === 'unshare') link.projects = link.projects.filter(p => p !== project);
    else {
      check(uuid(args.person) && (['pauseProject', 'resumeProject'].includes(args.command) ||
        (args.command === 'retry' && project.visibility === 'titles')));
      project.permissions = project.permissions.filter(p => p.person !== args.person || p.kind !== args.command);
      if (action === 'allow') project.permissions.push({ person: args.person, kind: args.command, since: Date.now() });
    }
  }
  save(db, link);
}

const commands = {
  pair: ['portal', 'name', 'code'], approve: ['portal', 'farm'], status: [], revoke: ['farm'], connect: [],
  share: ['project', 'name', 'visibility'], unshare: ['project'], allow: ['project', 'person', 'command'], disallow: ['project', 'person', 'command'],
};

export async function portalCommand(dir, [action, ...argv], print = console.log, dashboard = null) {
  let db;
  try {
    check(existsSync(join(dir, 'supervisor.db')), 'Select an initialized AIWorks data directory.');
    if (dashboard && (action === 'start' || action === 'stop')) {
      db = openPortal(dir);
      db.exec('BEGIN IMMEDIATE');
      const current = pairing(db);
      check(current?.approved && dashboard.revision === (current.revision ?? null), 'The farm changed. Refresh and try again.');
      if (action === 'start') checkOrigin(dir, current.portal);
      save(db, { ...current, automatic: action === 'start', revision: randomUUID() });
      db.exec('COMMIT');
      return;
    }
    check(Object.hasOwn(commands, action), 'Use portal ' + Object.keys(commands).join(' | '));
    const options = Object.fromEntries(commands[action].map(key => [key, { type: 'string' }]));
    const { values: args } = parseArgs({ args: argv, options });
    if (action === 'pair' && !args.code) check(!process.stdin.isTTY, 'Pipe the pairing code on stdin or use --code.');
    db = openPortal(dir);
    const keys = () => {
      const file = join(dir, 'config.json');
      const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
      return tokenStoreFrom(config.campaignApi?.credentialStore);
    };
    if (action === 'connect') {
      check(pairing(db)?.approved, 'Approve the pairing first.');
      const { connect } = await import('./relay.mjs');
      return await connect(db, dir, keys(), print, undefined, dashboard?.farmId);
    }
    db.exec('BEGIN IMMEDIATE');
    const link = pairing(db);
    if (dashboard && action !== 'pair') {
      check(link && dashboard.revision === (link.revision ?? null), 'The farm changed. Refresh and try again.');
    }
    if (action === 'pair') {
      check(!link, 'Revoke the previous pairing first.');
      await pair(db, dir, keys(), args);
    } else if (action !== 'status') {
      check(link, 'No pairing.');
      if (['approve', 'share', 'allow'].includes(action)) checkOrigin(dir, link.portal);
      if (action === 'revoke') {
        check(args.farm === link.farmId, 'Check the farm ID.');
        // Disable first. A broken credential helper must never keep a live relay authorized.
        save(db, { ...link, revoked: true, approved: false, projects: [] });
        db.exec('COMMIT');
        try { keys().set(link.ref, 'revoked'); }
        catch { throw new Refusal('Farm disabled. Restore the credential store and repeat revoke to retire the key.'); }
        db.prepare("DELETE FROM link WHERE json_extract(data, '$.ref')=?").run(link.ref);
        return print({ paired: false });
      } else if (action === 'approve') {
        check(!link.revoked && args.farm === link.farmId && origin(args.portal) === link.portal, 'Check the farm ID and portal address.');
        save(db, { ...link, approved: true, automatic: Boolean(dashboard) });
      } else configure(db, dir, link, action, args, dashboard);
    }
    if (action !== 'status') save(db, { ...pairing(db), revision: randomUUID() });
    db.exec('COMMIT');
    const current = pairing(db);
    if (!current) return print({ paired: false });
    const { portal, farmId, name, approved, projects } = current;
    print({ portal, farmId, name, approved, projects, automatic: Boolean(current.automatic), revision: current.revision ?? null, keyCleanupPending: Boolean(current.revoked) });
  } catch (error) {
    throw new Error(error instanceof Refusal ? error.message : 'Portal operation failed. Check the arguments, data directory, network and credential store.');
  } finally { db?.close(); }
}
