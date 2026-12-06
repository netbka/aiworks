import { reportDigest } from '../../src/supervisor/verification-evidence.mjs';

// A chain is opt-in and scoped to one tenant and repository. A shared issue number, title
// similarity or a task's "done" flag cannot identify related deliveries.
function packageKey(purpose, template) {
  const parts = template.split('{id}');
  if (parts.length !== 2 || !purpose.startsWith(parts[0]) || !purpose.endsWith(parts[1])) return null;
  const key = purpose.slice(parts[0].length, purpose.length - parts[1].length);
  return /^[\p{L}\p{N}_-]{1,100}$/u.test(key) ? key : null;
}

function validate(rule) {
  if (!rule?.tenant || !rule.repository || !Array.isArray(rule.stages) || rule.stages.length < 2 ||
      !Array.isArray(rule.verdicts) || !rule.verdicts.length) throw Error('Invalid delivery audit chain');
  for (const stage of rule.stages) {
    if (!stage.task || !stage.name || typeof stage.purpose !== 'string' ||
        stage.purpose.split('{id}').length !== 2) throw Error('Invalid delivery audit stage');
  }
  if (new Set(rule.stages.map(stage => stage.name)).size !== rule.stages.length ||
      new Set(rule.verdicts.map(v => v.value)).size !== rule.verdicts.length) throw Error('Ambiguous delivery audit rule');
  for (const v of rule.verdicts) {
    if (!v.value || !['success','failure'].includes(v.outcome) ||
        !Array.isArray(v.requiredLists) || !v.requiredLists.every(k => typeof k === 'string')) throw Error('Invalid delivery verdict contract');
  }
}

const outcomes = {
  success: 'Перенос подтверждён', failure: 'Перенос не выполнен', invalid: 'Итог не соответствует контракту получателя',
  rejected: 'Проверяющий вернул работу', pending: 'Ожидается принятая версия',
  missing: 'Нет подтверждённой версии', cancelled: 'Кампания отменена'
};

function resultOf(row, rule, readDecision) {
  if (row.control === 'cancelled' && row.state !== 'done') return 'cancelled';
  if (row.verification?.verdict === 'rejected') return 'rejected';
  if (row.state !== 'done') return 'pending';
  if (row.verification?.verdict !== 'accepted' || typeof row.result?.report !== 'string' ||
      !row.verified_sha || row.verification.targetSha !== row.verified_sha ||
      row.verification.reportDigest !== reportDigest(row.result.report)) return 'missing';
  const doc = readDecision(row.result.report);
  const verdict = rule.verdicts.find(v => v.value === doc?.verdict);
  if (!verdict || !verdict.requiredLists.every(k => Array.isArray(doc[k]) &&
      doc[k].some(text => typeof text === 'string' && text.trim()))) return 'invalid';
  return verdict.outcome;
}

function inspectChain(store, rule, readDecision) {
  validate(rule);
  const packages = new Map(), attempts = [];
  let unmatched = 0;
  for (const stage of rule.stages) {
    const rows = store.all(`SELECT c.id,c.control,c.created_at,json_extract(c.declaration,'$.purpose') AS purpose,
      t.state,t.result,t.verification,t.verified_sha FROM tasks t JOIN campaigns c ON c.id=t.campaign_id
      WHERE t.task_id=? AND json_extract(c.declaration,'$.target.tenantId')=? AND json_extract(c.declaration,'$.target.repository')=?
      ORDER BY c.created_at,c.id`, stage.task, rule.tenant, rule.repository);
    for (const row of rows) {
      const key = packageKey(row.purpose ?? '', stage.purpose);
      if (!key) { unmatched++; continue; }
      const outcome = resultOf(row, rule, readDecision);
      const attempt = { key, stage:stage.name, id:row.id, at:row.created_at, outcome };
      if (outcome === 'failure') {
        const problems = readDecision(row.result.report)?.problems;
        if (Array.isArray(problems)) attempt.reason = problems.filter(p=>typeof p==='string').slice(0,3).map(p=>p.slice(0,450)).join(' ');
      } else if (outcome === 'rejected') {
        attempt.reason = row.verification?.findings?.filter(f=>f.severity==='blocking' && typeof f.description==='string')
          .slice(0,3).map(f=>f.description.slice(0,450)).join(' ');
      } else if (outcome === 'invalid') {
        attempt.reason = 'Проверить итоговый JSON, значение вердикта и обязательные списки по контракту потребителя.';
      }
      attempts.push(attempt);
      if (!packages.has(key)) packages.set(key, new Map());
      const stages=packages.get(key), previous=stages.get(stage.name);
      stages.set(stage.name,{ latest:attempt, confirmed:outcome==='success'||Boolean(previous?.confirmed) });
    }
  }
  const last = rule.stages.at(-1).name;
  const rows = [...packages].map(([key, stages]) => [key, ...rule.stages.map(s => {
    const record = stages.get(s.name);
    if (!record) return 'Кампания не зарегистрирована';
    const latest = outcomes[record.latest.outcome];
    return record.confirmed && record.latest.outcome!=='success' ? latest+' · есть ранее подтверждённый перенос' : latest;
  })]);
  const transferred = [...packages.values()].filter(stages => stages.get(last)?.confirmed).length;
  return { title:rule.name ?? rule.repository, stages:rule.stages.map(s => s.name), rows, attempts, transferred, unmatched };
}

export function deliveryAudit(store, rules, readDecision) {
  const chains = rules.map(rule => inspectChain(store,rule,readDecision));
  const releases = store.all('SELECT campaign_id,task_id,destination,state,reason FROM releases ORDER BY created_at,id');
  const events = store.all(`SELECT campaign_id,kind,detail FROM journal WHERE kind IN
    ('release-waiting','publish-skipped','release-refused','release-incident','release-incident-resolved') ORDER BY seq`);
  const reasons = new Map();
  for (const event of events) {
    const detail = event.detail ?? {};
    const why = detail.reason?.startsWith('unclassified:') ? 'Изменения вне классификации выпуска' : detail.reason ?? event.kind;
    const key = JSON.stringify([event.kind, why]);
    const group = reasons.get(key) ?? { kind:event.kind, why, campaigns:new Set(), events:0 };
    group.campaigns.add(event.campaign_id); group.events++; reasons.set(key,group);
  }
  const counts = store.all('SELECT control,count(*) AS n FROM campaigns GROUP BY control ORDER BY control');
  const failures = store.all(`SELECT json_extract(outcome,'$.class') AS cause,count(*) AS runs,count(DISTINCT campaign_id) AS campaigns
    FROM operations WHERE outcome IS NOT NULL AND json_extract(outcome,'$.class')!='result' GROUP BY cause ORDER BY runs DESC,cause`);
  return {counts, failures, releases, chains, reasons:[...reasons.values()].map(g => [g.kind,g.why,g.events,g.campaigns.size])};
}

export function auditHtml(audit, history, {page,table,escape,utc}) {
  const latest = history[0];
  let body = '<a href="index.html">Итоговые отчёты кампаний</a><p>Последняя проверка — '+escape(utc(Date.now()))+
    '. Последнее изменение выборки — '+escape(utc(latest.at))+'. Источник — локальный журнал AIWorks.</p>'+
    table(['Состояние кампании','Количество'],audit.counts.map(c=>[c.control,c.n]));
  for (const c of audit.chains) {
    body+='<h2>'+escape(c.title)+'</h2><p>Пакетов — '+c.rows.length+', с подтверждённым результатом последнего этапа — '+c.transferred+
      '. Попыток с неизвестным ключом пакета — '+c.unmatched+'. Для каждого этапа показана последняя попытка. Ранее подтверждённый перенос учитывается и после неудачного повтора.</p>'+table(['Пакет',...c.stages],c.rows);
    body+='<details><summary>История всех попыток и причины</summary>'+table(['Пакет','Этап','Кампания','Создание UTC','Исход','Причина или следующая проверка'],c.attempts.map(a=>[a.key,a.stage,a.id,utc(a.at),outcomes[a.outcome],a.reason]))+'</details>';
  }
  if (!audit.chains.length) body+='<p>Для сопоставления этапов между кампаниями требуется правило идентификации пакета. Статистика выпусков и операций доступна ниже.</p>';
  body+='<h2>Причины остановок и попытки выпуска</h2>'+table(['Событие','Причина','Записей','Кампаний'],audit.reasons);
  body+=table(['Кампания','Задача','Назначение','Состояние выпуска','Последнее пояснение'],audit.releases.map(r=>[r.campaign_id,r.task_id,r.destination,r.state,r.reason]));
  body+='<h2>Ошибки операций</h2>'+table(['Класс ошибки','Операций','Кампаний'],audit.failures.map(f=>[f.cause,f.runs,f.campaigns]));
  body+='<p>Ошибки отдельных попыток и повторные ожидания могут встречаться у успешно завершённых кампаний. Отсутствие следующей кампании локализует разрыв. Причину согласования или отправки подтверждает журнал исходной системы.</p>';
  body+='<h2>История наблюдений</h2>'+table(['Изменение UTC','Закрытых кампаний','Пакетов во всех правилах','Пакетов с подтверждением последнего этапа','Непрочитанных итоговых вердиктов'],history.map(h=>[utc(h.at),h.closed,h.packages,h.delivered,h.invalid]));
  return page('Аудит доставки',body);
}
