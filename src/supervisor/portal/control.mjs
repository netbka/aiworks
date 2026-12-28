import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { projectKey } from '../project-settings.mjs';
import { applyScopedControl, goalControls } from '../../dashboard/supervisor.mjs';
import { pauseSummary } from '../../dashboard/views.mjs';
import { pairing } from './operator.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const frame = (type, fields) => ({ type, contractVersion: 2, ...fields });
const time = () => new Date().toISOString();

function read(dir, action) {
  const store = new Store(join(dir, 'supervisor.db'), { readOnly: true });
  try {
    store.db.exec('BEGIN');
    return action(store);
  } finally { store.close(); }
}

// Only aliases, opaque IDs and states cross the link. Even task titles can contain private paths.
export function snapshot(dir, link) {
  const hello = frame('hello', { farm: { name: link.name, version: '2' },
    projects: link.projects.map(({ projectId, name, permissions }) => ({
      projectId, name, visibility: 'counters', allowedKinds: [...new Set(permissions.map(p => p.kind))],
    })) });
  return read(dir, store => {
    const goals = goalControls(store);
    const bindings = new Map();
    const projects = link.projects.map(({ projectId, key }) => {
      const group = goals.filter(g => projectKey(g.project) === key);
      bindings.set(projectId, pauseSummary(group, { kind: 'project', project: key }));
      const tasks = [];
      for (const goal of group) {
        const running = new Set(store.openOperations(goal.id).map(r => r.task_id));
        for (const t of store.all('SELECT task_id,state,version,updated_at,blocked IS NOT NULL AS blocked FROM tasks WHERE campaign_id=?', goal.id)) {
          if (tasks.length >= 2000) throw new Error('Project exceeds the task limit.');
          const state = t.state === 'done' ? 'done' : running.has(t.task_id) ? 'running'
            : goal.control === 'paused' ? 'paused' : t.blocked ? 'waiting' : 'queued';
          tasks.push({ taskId: digest([projectId, goal.id, t.task_id]), version: String(t.version), state,
            ...(state === 'waiting' && { waitingFor: 'other' }), updatedAt: new Date(t.updated_at).toISOString() });
        }
      }
      return { projectId, visibility: 'counters', tasks };
    });
    return { hello, bindings, state: frame('state', { stateVersion: randomUUID(), sentAt: time(), projects }) };
  });
}

function valid(m) {
  const by = m?.requestedBy;
  return m?.type === 'command' && m.contractVersion === 2 && uuid(m.commandId) && uuid(by?.personId) &&
    by.role === 'admin' && ['cabinet', 'bot'].includes(by.via) && Object.keys(by).length === 3 &&
    Object.keys(m).length === 7 && ['pauseProject', 'resumeProject'].includes(m.kind) &&
    uuid(m.args?.projectId) && Object.keys(m.args).length === 1 && typeof m.issuedAt === 'string' &&
    Number.isFinite(Date.parse(m.issuedAt)) && new Date(m.issuedAt).toISOString() === m.issuedAt;
}

// A project pause made locally or by another pairing is never ours to lift.
function pausedHere(db, dir, farm, projectId, goals) {
  return read(dir, store => goals.every(({ campaignId }) => {
    const row = store.get(`SELECT detail FROM journal WHERE campaign_id=? AND kind IN ('paused','dashboard-command')
      ORDER BY seq DESC LIMIT 1`, campaignId);
    return row?.detail?.action === 'pause' && db.prepare(`SELECT 1 FROM receipts
      WHERE farm=? AND project=? AND kind='pauseProject' AND request=? AND reason IS NULL`)
      .get(farm, projectId, row.detail.requestId);
  }));
}

function apply(db, dir, farm, message, bindings, requestId) {
  const { args: { projectId }, requestedBy: { personId }, kind } = message;
  const issued = Date.parse(message.issuedAt), age = Date.now() - issued;
  if (age > 300000) return 'expired';
  if (age < -60000) return 'invalid';
  const link = pairing(db);
  const project = link?.approved && link.farmId === farm && link.projects.find(p => p.projectId === projectId);
  if (!project || !project.permissions.some(p => p.kind === kind && p.person === personId && p.since <= issued)) return 'kindNotAllowed';
  const action = kind === 'pauseProject' ? 'pause' : 'resume';
  const goals = bindings.get(projectId)?.[action];
  if (!goals?.length || (action === 'resume' && !pausedHere(db, dir, farm, projectId, goals))) return 'wrongState';
  // This rechecks every version and scope in one transaction, including the trusted revision on resume.
  applyScopedControl(dir, { requestId, action, scope: 'project', project: project.key, goals });
  return null;
}

export function command(db, dir, farm, message, bindings) {
  const { commandId } = message;
  if (!uuid(commandId)) throw new Error('Invalid command ID.');
  const result = (reasonCode, at = time()) => frame('commandResult', { commandId, at,
    ...(reasonCode ? { status: 'refused', reasonCode } : { status: 'done' }) });
  if (!valid(message)) return result('invalid');

  // Commit the intent before the supervisor transaction. After a crash consult its atomic receipt, never reapply.
  const hash = digest(message), request = randomUUID(), at = time();
  const inserted = db.prepare(`INSERT OR IGNORE INTO receipts(farm,id,digest,person,project,kind,at,request,reason)
    VALUES(?,?,?,?,?,?,?,?,'pending')`).run(farm, commandId, hash, message.requestedBy.personId, message.args.projectId, message.kind, at, request);
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM receipts WHERE farm=? AND id=?').get(farm, commandId);
    if (row.digest !== hash) return result('invalid');
    if (row.reason !== 'pending') return result(row.reason, row.at);
    let reason;
    try {
      if (inserted.changes) reason = apply(db, dir, farm, message, bindings, request);
      else reason = read(dir, s => s.get('SELECT 1 FROM events WHERE dedup_key=?', 'dashboard:' + row.request)) ? null : 'failed';
    } catch { reason = 'failed'; }
    db.prepare('UPDATE receipts SET reason=? WHERE farm=? AND id=?').run(reason, farm, commandId);
    return result(reason, row.at);
  } finally { db.exec('COMMIT'); }
}
