import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const databaseName = 'refusals.db';
const kept = 1000;

function nextAction(status, code) {
  if (code === 'RUNTIME_NOT_MERGED' || code.startsWith('GOVERNANCE_ROOT_')) return 'check-farm';
  if (status >= 500 || status === 429 || status === 408) return 'retry-same-farm';
  if (status === 403) return 'check-access';
  if (code.includes('AUTHORIZATION') || code.includes('APPROVAL')) return 'check-authorization';
  if (status === 409) return 'check-campaign';
  return 'correct-request';
}

// The audit retains only server-generated metadata. In particular a validation message can contain the caller's
// property names, and even a syntactically valid campaign id could be a credential. Neither is stored.
function record(dataDir, requestId, project, status, code, { field, actual, max, action }) {
  const directory = join(dataDir, 'admission-audit');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, databaseName));
  try {
    db.exec(`PRAGMA busy_timeout=1000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS refusals(
        request_id TEXT UNIQUE NOT NULL, at INTEGER NOT NULL, project TEXT, status INTEGER NOT NULL,
        code TEXT NOT NULL, field TEXT, actual INTEGER, max INTEGER, action TEXT NOT NULL
      );`);
    db.prepare('INSERT INTO refusals VALUES(?,?,?,?,?,?,?,?,?)')
      .run(requestId, Date.now(), project, status, code, field, actual, max, action);
    db.prepare('DELETE FROM refusals WHERE rowid <= (SELECT rowid FROM refusals ORDER BY rowid DESC LIMIT 1 OFFSET ?)').run(kept);
    db.exec('COMMIT');
  } finally { db.close(); }
}

export function admissionRefusal(dataDir, projectId, failure) {
  const requestId = randomUUID();
  const status = failure.status ?? 503;
  const code = failure.status && typeof failure.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code)
    ? failure.code : 'SERVICE_UNAVAILABLE';
  const action = nextAction(status, code);
  const { field = null, actual = null, max = null } = failure.fieldIssue ?? {};
  const refusal = { field, actual, max, action, retryable: action === 'retry-same-farm' };
  let auditRecorded = true;
  try { record(dataDir, requestId, projectId, status, code, refusal); }
  catch { auditRecorded = false; }
  const error = failure.status ? failure.message : 'AIWorks is busy or not running right now. Try again in a minute.';
  return [status, { error, code, requestId, refusal, auditRecorded }];
}

export function recentAdmissionRefusals(dataDir) {
  const file = join(dataDir, 'admission-audit', databaseName);
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=1000');
    return db.prepare('SELECT request_id AS requestId, at, project, status, code, field, actual, max, action FROM refusals ORDER BY rowid DESC LIMIT 100').all();
  } finally { db.close(); }
}

const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const actions = {
  'correct-request': 'Исправить задание перед повтором', 'check-access': 'Проверить права проекта',
  'check-farm': 'Проверить конфигурацию фермы', 'check-authorization': 'Проверить разрешение на кампанию',
  'check-campaign': 'Сверить состояние кампании', 'retry-same-farm': 'Проверить результат на той же ферме перед повтором',
};

export function admissionRefusalsHtml(rows) {
  const heading = 'Отказы в приёме кампаний';
  const table = rows.length ? '<table><thead><tr>' + ['Время UTC','Проект','HTTP','Причина','Поле','Получено','Максимум','Что сделать','Номер запроса']
    .map(label => '<th>' + label + '</th>').join('') + '</tr></thead><tbody>' + rows.map(r => '<tr>' +
      [new Date(r.at).toISOString(), r.project, r.status, r.code, r.field, r.actual, r.max, actions[r.action], r.requestId]
        .map(value => '<td>' + escape(value) + '</td>').join('') + '</tr>').join('') + '</tbody></table>' : '<p>Записанных отказов нет.</p>';
  return '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + heading + '</title><main><a href="/">AIWorks</a><h1>' + heading + '</h1>' + table + '</main></html>';
}
