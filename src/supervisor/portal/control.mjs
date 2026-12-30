import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../store.mjs';
import { projectKey } from '../project-settings.mjs';
import { applyScopedControl, goalControls } from '../../dashboard/supervisor.mjs';
import { pauseSummary } from '../../dashboard/views.mjs';
import { checkOrigin, pairing } from './operator.mjs';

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

// The names of tasks and raw errors are private even in the itemized view.
function retryable(t) {
  return ['pending', 'implemented'].includes(t.state) && !t.blocked && t.retry_at > Date.now() &&
    /^(timeout|spawn-failed|exit-without-result|lost|error): /.test(t.last_error ?? '');
}

function progress(t, state) {
  if (state === 'failed') return 'Worker error · retry scheduled';
  if (state === 'waiting') return 'Blocked · check local dashboard';
  if (t.state === 'verified') return 'Verified';
  if (['implemented', 'verifying'].includes(t.state)) return 'Verification';
  return state === 'done' ? 'Completed' : 'Implementation';
}
export function snapshot(dir, link) {
  const hello = frame('hello', { farm: { name: link.name, version: '2' },
    projects: link.projects.map(({ projectId, name, permissions, visibility = 'counters' }) => ({
      projectId, name, visibility, allowedKinds: [...new Set(permissions.map(p => p.kind))],
    })) });
  return read(dir, store => {
    const goals = goalControls(store);
    const bindings = new Map();
    const projects = link.projects.map(({ projectId, key, visibility = 'counters' }) => {
      const group = goals.filter(g => projectKey(g.project) === key);
      bindings.set(projectId, pauseSummary(group, { kind: 'project', project: key }));
      const tasks = [];
      for (const goal of group) {
        const running = new Set(store.openOperations(goal.id).map(r => r.task_id));
        for (const t of store.all('SELECT task_id,state,version,updated_at,retry_at,last_error,blocked IS NOT NULL AS blocked FROM tasks WHERE campaign_id=?', goal.id)) {
          if (tasks.length >= 2000) throw new Error('Project exceeds the task limit.');
          const detailed = visibility === 'titles';
          const state = ['done', 'cancelled'].includes(t.state) ? t.state : running.has(t.task_id) ? 'running'
            : goal.control === 'paused' ? 'paused' : t.blocked ? 'waiting' : retryable(t) ? 'failed' : 'queued';
          const taskId = digest([projectId, goal.id, t.task_id]);
          if (detailed && state === 'failed') bindings.set(taskId, { projectId, goal, task: t.task_id, version: t.version });
          tasks.push({ taskId, version: String(t.version), state,
            ...(detailed && { title: 'Step ' + (tasks.length + 1) + ' · ' + progress(t, state) }),
            ...(state === 'waiting' && { waitingFor: 'other' }), updatedAt: new Date(t.updated_at).toISOString() });
        }
      }
      return { projectId, visibility, tasks };
    });
    return { hello, bindings, state: frame('state', { stateVersion: randomUUID(), sentAt: time(), projects }) };
  });
}

function valid(m) {
  const by = m?.requestedBy;
  return m?.type === 'command' && m.contractVersion === 2 && uuid(m.commandId) && uuid(by?.personId) &&
    by.role === 'admin' && ['cabinet', 'bot'].includes(by.via) && Object.keys(by).length === 3 &&
    Object.keys(m).length === 7 && ['pauseProject', 'resumeProject', 'retry'].includes(m.kind) &&
    (m.kind === 'retry' ? typeof m.args?.taskId === 'string' && /^[a-f0-9]{64}$/.test(m.args.taskId) : uuid(m.args?.projectId)) &&
    Object.keys(m.args).length === 1 && typeof m.issuedAt === 'string' &&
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

function apply(db, dir, farm, message, bindings, requestId, managedFarm) {
  const { requestedBy: { personId }, kind } = message;
  const retry = kind === 'retry' ? bindings.get(message.args.taskId) : null;
  const projectId = retry?.projectId ?? message.args.projectId;
  const issued = Date.parse(message.issuedAt), age = Date.now() - issued;
  if (age > 300000) return 'expired';
  if (age < -60000) return 'invalid';
  const link = pairing(db);
  if (managedFarm && (!link?.automatic || link.farmId !== managedFarm)) return 'kindNotAllowed';
  if (link) checkOrigin(dir, link.portal);
  const project = link?.approved && link.farmId === farm && link.projects.find(p => p.projectId === projectId);
  if (!project || !project.permissions.some(p => p.kind === kind && p.person === personId && p.since <= issued)) return 'kindNotAllowed';
  if (kind === 'retry') {
    // Only advance an existing worker backoff. Never clear a blocker, quota, failure count or local pause.
    if (!retry || project.visibility !== 'titles') return 'wrongState';
    const store = new Store(join(dir, 'supervisor.db'));
    try {
      return store.tx(() => {
        const c = store.campaign(retry.goal.id);
        const t = store.task(retry.goal.id, retry.task);
        if (c?.control !== 'registered' || c.version !== retry.goal.version || c.scope_digest !== retry.goal.scopeDigest ||
            c.authorization_version !== retry.goal.authorizationVersion || t?.version !== retry.version ||
            t.updated_at > issued || !retryable(t) || store.openOperations(c.id).some(o => o.task_id === retry.task)) return 'wrongState';
        const now = Date.now();
        store.patch('tasks', { campaign_id: c.id, task_id: retry.task }, t.version, { retry_at: now }, now);
        store.addEvent(c.id, 'portal-retry', { task: retry.task }, 'dashboard:' + requestId, now);
        store.journal(c.id, 'portal-retry', { task: retry.task, requestId }, now);
        return null;
      });
    } finally { store.close(); }
  }
  const action = kind === 'pauseProject' ? 'pause' : 'resume';
  const goals = bindings.get(projectId)?.[action];
  if (!goals?.length || (action === 'resume' && !pausedHere(db, dir, farm, projectId, goals))) return 'wrongState';
  // This rechecks every version and scope in one transaction, including the trusted revision on resume.
  applyScopedControl(dir, { requestId, action, scope: 'project', project: project.key, goals });
  return null;
}

export function command(db, dir, farm, message, bindings, managedFarm) {
  const { commandId } = message;
  if (!uuid(commandId)) throw new Error('Invalid command ID.');
  const result = (reasonCode, at = time()) => frame('commandResult', { commandId, at,
    ...(reasonCode ? { status: 'refused', reasonCode } : { status: 'done' }) });
  if (!valid(message)) return result('invalid');

  // Commit the intent before the supervisor transaction. After a crash consult its atomic receipt, never reapply.
  const hash = digest(message), request = randomUUID(), at = time();
  const inserted = db.prepare(`INSERT OR IGNORE INTO receipts(farm,id,digest,person,project,kind,at,request,reason)
    VALUES(?,?,?,?,?,?,?,?,'pending')`).run(farm, commandId, hash, message.requestedBy.personId, message.args.projectId ?? bindings.get(message.args.taskId)?.projectId ?? '', message.kind, at, request);
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM receipts WHERE farm=? AND id=?').get(farm, commandId);
    if (row.digest !== hash) return result('invalid');
    if (row.reason !== 'pending') return result(row.reason, row.at);
    let reason;
    try {
      if (inserted.changes) reason = apply(db, dir, farm, message, bindings, request, managedFarm);
      else reason = read(dir, s => s.get('SELECT 1 FROM events WHERE dedup_key=?', 'dashboard:' + row.request)) ? null : 'failed';
    } catch { reason = 'failed'; }
    db.prepare('UPDATE receipts SET reason=? WHERE farm=? AND id=?').run(reason, farm, commandId);
    return result(reason, row.at);
  } finally { db.exec('COMMIT'); }
}
