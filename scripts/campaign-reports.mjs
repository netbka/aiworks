// Local closeout reports. The supervisor store is always opened read-only.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Store } from '../src/supervisor/store.mjs';
import { specOf } from '../src/supervisor/plan.mjs';
import { writeAtomic } from '../src/supervisor/proc.mjs';
import { reportDigest } from '../src/supervisor/verification-evidence.mjs';
import { actualModels, campaignRunRows } from './lib/campaign-quality.mjs';
import { deliveryAudit, auditHtml } from './lib/delivery-audit.mjs';

const { values } = parseArgs({ options: { data: { type: 'string' }, reviews: { type: 'string' } } });
if (!values.data) throw Error('Usage: node scripts/campaign-reports.mjs --data <supervisor-directory> [--reviews <private-scorecard-directory>]');
const data = resolve(values.data), output = join(data, 'campaign-reports');
const reviews = resolve(values.reviews ?? join(data, '..', 'process-scorecard'));
const json = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const optional = file => existsSync(file) ? json(file) : {};
const calibration = optional(join(reviews, 'blind-verdicts.json'));
const notes = optional(join(reviews, 'reviews.json')).cases ?? {};
const rubric = Object.fromEntries(Object.entries(calibration.profiles ?? {}).filter(([key, v]) =>
  ['I1','I2','V1','V2'].includes(key) && Number.isInteger(v.points) && v.points >= 0 && v.points <= 4).map(([key, v]) => [key, v.points]));
const batches = join(reviews, 'blind-batches'), audits = new Map();
const readAudits = batch => {
  for (const [id, item] of Object.entries(batch.cases ?? {})) {
    if (!audits.has(id)) audits.set(id, []);
    audits.get(id).push(item);
  }
};
readAudits(calibration);
if (existsSync(batches)) for (const name of readdirSync(batches).sort()) {
  if (/^[a-f0-9]{64}\.json$/.test(name)) readAudits(json(join(batches, name)));
}
const revision = reportDigest(JSON.stringify([8, rubric]));
const releaseEvents = "'published','merged','release-waiting','release-incident','release-incident-resolved','deploy-tool-call','publish-skipped','publish-finished','release-stopped','release-refused','release-covered'";
const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const table = (headers, rows) => '<div class="scroll"><table><thead><tr>' + headers.map(h => '<th>'+escape(h)+'</th>').join('') +
  '</tr></thead><tbody>' + rows.map(row => '<tr>'+row.map(v => '<td>'+escape(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
const page = (title, body) => '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(title)+'</title><style>body{font:16px/1.5 system-ui;color:#183d35;background:#fafbf8;max-width:76rem;margin:auto;padding:2rem}h1{line-height:1.15}h2{margin-top:2rem}a{color:#125843}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;background:white}th,td{padding:.5rem;text-align:left;vertical-align:top;border-bottom:1px solid #d3dfd7;overflow-wrap:anywhere}th{background:#e5eee7}p{max-width:90ch}small{color:#435b50}</style><main><h1>'+escape(title)+'</h1>'+body+'</main></html>';
const roles = { implement:'Исполнение', repair:'Исправление', verify:'Проверка' };
const grade = n => Number.isInteger(n) && n>=0 && n<=4 ? n+'/4' : '—';
const utc = ms => new Date(ms).toISOString().slice(0,19).replace('T',' ')+' UTC';

// Some tasks deliver an operational decision inside a report. A verifier may accept a truthful failure report.
function decision(report) {
  if (typeof report !== 'string') return null;
  const text = report.trim();
  const block = [...text.matchAll(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim)].at(-1);
  const tail = [...text.matchAll(/(?:^|\n)[ \t]*(?=\{\s*"verdict"\s*:)/g)].at(-1);
  const candidate = block && block.index + block[0].length === text.length ? block[1]
    : tail ? text.slice(tail.index + tail[0].length) : text;
  try {
    const d = JSON.parse(candidate);
    if (typeof d?.verdict==='string' && /^[A-Z][A-Z0-9_-]{1,48}$/.test(d.verdict)) return d;
  } catch { /* A previous example cannot supply the final operational decision. */ }
  return /"verdict"\s*:/.test(report) ? { verdict: 'Нет распознаваемого итогового JSON' } : null;
}

function render(store, c) {
  const tasks = store.all('SELECT * FROM tasks WHERE campaign_id=? ORDER BY ord',c.id);
  const ops = store.all('SELECT * FROM operations WHERE campaign_id=? ORDER BY task_id,seq',c.id);
  const declaration = c.declaration, items = [], rows = [], actions = [], findings = [], excerpts = [], authors = [];
  const authority = store.get("SELECT detail FROM journal WHERE campaign_id=? AND kind='registered' ORDER BY seq LIMIT 1",c.id)?.detail?.authority;
  const coordinator = authority && store.get("SELECT r.id,r.outcome FROM work_drafts d JOIN coordinator_runs r ON r.id=d.run_id WHERE json_extract(d.declaration,'$.campaignId')=? AND d.authority_digest=? ORDER BY d.version DESC LIMIT 1",c.id,authority);
  const planner = coordinator ? actualModels({kind:'coordinator',outcome:coordinator.outcome}) : null;
  if (coordinator) {
    rows.push(['План кампании',coordinator.id,'Координация',planner,coordinator.outcome?.class,null,'—']);
    const artifact=reportDigest(JSON.stringify(coordinator.outcome?.value??coordinator.outcome??null));
    for(const review of audits.get(coordinator.id)??[]) {
      if(review.artifact===artifact) excerpts.push(['План кампании',coordinator.id,planner,grade(review.points),review.reason]);
    }
  }
  for (const t of tasks) {
    const spec = specOf(store,c.id,t.task_id,declaration);
    const note = notes[c.id+'/'+t.task_id];
    const taskOps = ops.filter(op=>op.task_id===t.task_id);
    const observed = campaignRunRows(taskOps,spec?.deliverable,rubric,audits);
    const final = decision(t.result?.report);
    items.push([t.task_id,spec?.title,t.state,t.verification?.verdict,final?.verdict]);
    const parent=store.get(`SELECT o.kind,o.executor_kind,o.outcome,o.routing FROM task_specs s JOIN plan_amendments a
      ON a.campaign_id=s.campaign_id AND a.seq=s.amendment_seq JOIN operations o ON o.id=a.source_operation AND o.campaign_id=s.campaign_id
      WHERE s.campaign_id=? AND s.task_id=? AND s.cancelled_at IS NULL ORDER BY s.revision DESC LIMIT 1`,c.id,t.task_id);
    authors.push([t.task_id,parent ? actualModels(parent) : (note?.author??planner??'Нет подтверждённой записи')]);
    for (const r of observed) {
      rows.push([t.task_id,r.seq,roles[r.role]??r.role,r.model,r.result,r.candidate,grade(r.score)]);
      for (const a of r.audited) excerpts.push([t.task_id,r.seq,r.model,grade(a.points),a.reason]);
    }
    for (const op of taskOps) {
      const value=op.outcome?.value;
      if(op.kind==='verify' && op.outcome?.class==='result' && value?.verdict==='rejected') {
        for(const f of value.findings??[]) if (f.severity==='blocking') findings.push([t.task_id,op.seq,f.description]);
      }
    }
    for(const problem of Array.isArray(final?.problems)?final.problems:[]) if (typeof problem==='string') findings.push([t.task_id,'Итог',problem]);
    for(const l of note?.lessons??[]) actions.push([t.task_id,l.problem,l.why,l.action,l.result,l.next]);
  }
  const events=store.all('SELECT kind,at,detail FROM journal WHERE campaign_id=? AND kind IN ('+releaseEvents+') ORDER BY seq',c.id);
  const releases=store.all('SELECT task_id,destination,state,step,reason FROM releases WHERE campaign_id=? ORDER BY created_at',c.id);
  const waits=new Map(), calls=new Map();
  for(const e of events){
    const d=e.detail??{};
    if(e.kind==='release-waiting') waits.set(JSON.stringify([d.task,d.destination,d.reason]),[utc(e.at),d.task,d.destination,d.reason]);
    if(e.kind==='deploy-tool-call'){
      const key=JSON.stringify([d.server,d.tool,d.exitCode]);
      calls.set(key,(calls.get(key)??0)+1);
    }
  }
  let body='<a href="index.html">Все кампании</a> · <a href="audit.html">Аудит доставки</a><p>'+escape(c.id)+' · '+escape(c.control)+' · '+escape(declaration.target?.environment)+'</p><p>'+escape(declaration.purpose)+'</p>';
  body+='<h2>Результаты задач</h2>'+table(['Задача','Название','Состояние','Приёмка работы','Вердикт внутри отчёта'],items);
  body+='<h2>Постановка</h2>'+table(['Задача','Постановщик'],authors);
  body+='<h2>Исполнение и проверка</h2>'+ (rows.length?table(['Задача','Запуск','Роль','Модель','Результат','Проверенный запуск','Балл по наблюдению'],rows):'<p>Запуски отсутствуют.</p>');
  body+='<p>Балл исполнителя отражает приёмку версии, балл проверяющего — документирование критериев. Прочерк означает недостаток доказательств или отсутствие калибровки.</p>';
  body+='<h2>Слепая оценка содержания</h2>'+(excerpts.length?table(['Задача','Запуск','Автор после раскрытия','Оценка фрагмента','Обоснование'],excerpts):'<p>Слепая оценка фрагмента с подтверждённой контрольной суммой отсутствует.</p>');
  body+='<h2>Публикация и выпуск</h2><p>Записей о публикации результата — '+events.filter(e=>e.kind==='published').length+', о слиянии — '+events.filter(e=>e.kind==='merged').length+'.</p>';
  body+=releases.length?table(['Задача','Назначение','Состояние выпуска','Шаг','Причина или закрытие инцидента'],releases.map(r=>[r.task_id,r.destination,r.state,r.step,r.reason])):'<p>В реестре выпусков отдельной попытки нет. Для переноса через инструмент смотрите вердикт внутри отчёта, его приёмку и вызовы ниже.</p>';
  if(calls.size)body+=table(['Сервер','Инструмент','Код выхода','Вызовы'],[...calls].map(([key,n])=>[...JSON.parse(key),n]));
  if(waits.size)body+=table(['Последнее наблюдение UTC','Задача','Назначение','Причина ожидания выпуска'],[...waits.values()]);
  const decisions=events.filter(e=>['publish-skipped','publish-finished','release-stopped','release-refused','release-covered','release-incident','release-incident-resolved'].includes(e.kind));
  if(decisions.length)body+=table(['Время UTC','Событие выпуска','Причина или результат'],decisions.map(e=>[utc(e.at),e.kind,e.detail?.reason??e.detail?.note??e.detail?.state]));
  if(findings.length)body+='<h2>Что помешало</h2>'+table(['Задача','Проверка','Замечание'],findings);
  if(actions.length)body+='<h2>Причины и исправления</h2>'+table(['Задача','Проблема','Причина','Действие','Результат','Следующая проверка'],actions);
  return page(declaration.title??c.id,body);
}

function refreshAudit(store,cache,closed) {
  const policy=optional(join(data,'delivery-audit.json'));
  const audit=deliveryAudit(store,policy.chains??[],decision);
  cache.exec('CREATE TABLE IF NOT EXISTS audit_history (digest TEXT NOT NULL,at INTEGER NOT NULL,closed INTEGER,packages INTEGER,delivered INTEGER,invalid INTEGER)');
  const digest=reportDigest(JSON.stringify(audit));
  const last=cache.prepare('SELECT digest FROM audit_history ORDER BY rowid DESC LIMIT 1').get();
  if(last?.digest!==digest) {
    const total=field=>audit.chains.reduce((n,c)=>n+field(c),0);
    cache.prepare('INSERT INTO audit_history VALUES (?,?,?,?,?,?)').run(digest,Date.now(),closed,
      total(c=>c.rows.length),total(c=>c.transferred),total(c=>c.attempts.filter(a=>a.outcome==='invalid').length));
  }
  const history=cache.prepare('SELECT * FROM audit_history ORDER BY rowid DESC LIMIT 30').all();
  const auditPath=join(output,'audit.html'), html=auditHtml(audit,history,{page,table,escape,utc});
  if(!existsSync(auditPath)||readFileSync(auditPath,'utf8')!==html)writeAtomic(auditPath,html);
}

// Serialize concurrent writers, recover partial writes and regenerate missing artifacts on restart.
const store=new Store(join(data,'supervisor.db'),{readOnly:true});
mkdirSync(output,{recursive:true});
const cache=new DatabaseSync(join(output,'catalog.db'));
try {
  cache.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, signature TEXT NOT NULL); BEGIN IMMEDIATE');
  store.db.exec('BEGIN');
  const campaigns=store.all(`SELECT c.id,c.control,c.created_at,c.version,c.updated_at,
    (SELECT max(t.updated_at) FROM tasks t WHERE t.campaign_id=c.id) AS task_at,
    (SELECT max(o.updated_at) FROM operations o WHERE o.campaign_id=c.id) AS op_at,
    (SELECT max(j.seq) FROM journal j WHERE j.campaign_id=c.id AND j.kind IN (${releaseEvents})) AS event,
    (SELECT max(r.updated_at) FROM releases r WHERE r.campaign_id=c.id) AS release_at
    FROM campaigns c WHERE c.control IN ('finished','cancelled') ORDER BY c.created_at DESC,c.id`);
  const cached=cache.prepare('SELECT signature FROM reports WHERE id=?');
  const save=cache.prepare('INSERT INTO reports VALUES (?,?) ON CONFLICT(id) DO UPDATE SET signature=excluded.signature');
  const localEvidence=new Map();
  function attach(id,value) {
    if (!localEvidence.has(id)) localEvidence.set(id,[]);
    localEvidence.get(id).push(value);
  }
  for (const [key,note] of Object.entries(notes)) attach(key.split('/')[0],[key,note]);
  for (const [id,items] of audits) {
    const op=store.get('SELECT campaign_id FROM operations WHERE id=?',id);
    if (op) attach(op.campaign_id,[id,items]);
    else for(const d of store.all("SELECT DISTINCT json_extract(declaration,'$.campaignId') AS campaign FROM work_drafts WHERE run_id=?",id)) attach(d.campaign,[id,items]);
  }
  const links=[];
  let updated=0,failed=0;
  for(const c of campaigns){
    const file=reportDigest(c.id)+'.html', dest=join(output,file);
    const signature=reportDigest(JSON.stringify([revision,c,localEvidence.get(c.id)]));
    if(cached.get(c.id)?.signature!==signature||!existsSync(dest)){
      try {
        writeAtomic(dest,render(store,store.campaign(c.id)));
        save.run(c.id,signature);updated++;
      } catch(error) {
        failed++;
        console.error('Could not refresh campaign report',c.id,error.code??error.name);
        links.push('<li>'+escape(c.id)+' · ошибка обновления</li>');
        continue;
      }
    }
    links.push('<li><a href="'+file+'">'+escape(c.id)+'</a> · '+escape(c.control)+'</li>');
  }
  const index=page('Отчёты по завершённым кампаниям','<p><a href="audit.html">Аудит доставки и история наблюдений</a></p><p>Завершено или отменено — '+links.length+'. Сначала показаны недавно созданные кампании.</p><ul>'+links.join('')+'</ul>');
  const indexPath=join(output,'index.html');
  if(!existsSync(indexPath)||readFileSync(indexPath,'utf8')!==index)writeAtomic(indexPath,index);
  try {
    refreshAudit(store,cache,campaigns.length);
  } catch (error) {
    failed++;
    console.error('Delivery audit could not refresh. Campaign reports are available.',error.message);
  }
  store.db.exec('COMMIT');cache.exec('COMMIT');
  console.log(JSON.stringify({campaigns:campaigns.length,updated,failed}));
  if(failed)process.exitCode=1;
} finally {store.db.close();cache.close();}
