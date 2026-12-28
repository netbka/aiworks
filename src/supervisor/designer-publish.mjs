// Designer publishing for the deploy tools (deploy-tool.mjs `designer_publish`). Wiki package 164 (22.12.2026): TEST and
// PROD hold the contracts Solution as its author, where the import refuses a changed form («collision») or skips it, and a
// process template imported from DEV2 pins its task forms to DEV2's version numbers (DEV2's contract process pins the
// director's form at 11 while TEST holds 8, and two other forms at 2 where TEST holds 3: an older TEST form, silently).
// So a form or screen is written here the way the Designer writes it — sign in as the tier's administrator, compile on the
// target, lock, PUT the descriptor as published, unlock — and a process template is published with each form pinned to
// the version the target holds now, after that form was checked to equal the source's. Everything is taken from this
// run's export of the source server, never typed by the worker, and read back after the write.
// aiworks#92 (23.12.2026): the target builds the code a process runs only from a saved draft. A process published straight
// from its published state — or imported without its built code — kept running stale code («<fn> is not defined») while
// its source and read-back matched. So a process is always saved as a draft first and then published, as the Designer
// does, also when its source already equals the target's.
// aiworks#99 (28.12.2026): even so the target may skip the build when the script equals the one it already published: a
// process newly brought by an import stayed without code through three such publications, a changed text was built at
// once, and so was the original text published after it. So an unchanged script goes out twice: marked, then as it is.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { variableShape } from './doc-templates.mjs';

const refusal = (message) => Object.assign(new Error(message), { refusal: true });
const stable = (value) => value && typeof value === 'object'
  ? Array.isArray(value) ? value.map(stable) : Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
  : value;
/** sha256 of a value with its object keys sorted: what two servers hold is compared by it. */
export const digest = (value) => createHash('sha256').update(JSON.stringify(stable(value) ?? null)).digest('hex');

// A module's namespace is ext_<uuid>, so a segment may hold hyphens after its first character.
const NAMESPACE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}(\.[A-Za-z0-9_][A-Za-z0-9_-]{0,63}){0,3}$/;
const OBJECT_CODE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,119}$/;
/** `namespace/code` of a widget or process template, or null. */
export function objectName(value) {
  if (typeof value !== 'string') return null;
  const at = value.lastIndexOf('/');
  const namespace = value.slice(0, at), code = value.slice(at + 1);
  return at > 0 && NAMESPACE.test(namespace) && OBJECT_CODE.test(code) ? { namespace, code } : null;
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const isFile = (file) => existsSync(file) && statSync(file).isFile();

/** The export paths of a widget and of a process template (forward slashes, from the Solution's root). */
export const widgetPaths = ({ namespace, code }) => [`widgets/entities/${namespace}/${code}`,
  `widgets/entities/${namespace}/${code}.client.ts`, `widgets/entities/${namespace}/${code}.server.ts`];
export const templatePath = ({ namespace, code }) => `processor/entities/${namespace}/template/${code}.json`;
export const templatePaths = (name) => [templatePath(name), templatePath(name).replace(/\.json$/, '.ts')];

/**
 * A widget of an exported Solution: its entity file with the descriptor, whose scripts are the `.client.ts` and
 * `.server.ts` files beside it (they are the source; the JSON copy may lag). Null when the export has no such widget.
 */
export function sourceWidget(dir, name) {
  const [entityPath, clientPath, serverPath] = widgetPaths(name).map((path) => join(dir, ...path.split('/')));
  if (!isFile(entityPath)) return null;
  let entity;
  try { entity = readJson(entityPath); } catch { throw refusal(`${name.namespace}/${name.code}: the export's widget file is not JSON.`); }
  if (entity?.namespace !== name.namespace || entity?.code !== name.code || !entity.descriptor || typeof entity.descriptor !== 'object') {
    throw refusal(`${name.namespace}/${name.code}: the export's widget file names another widget or has no descriptor.`);
  }
  const descriptor = { ...entity.descriptor };
  if (isFile(clientPath)) descriptor.clientScripts = readFileSync(clientPath, 'utf8');
  if (isFile(serverPath)) descriptor.serverScripts = readFileSync(serverPath, 'utf8');
  return { ...name, entity, descriptor, dataFields: boundFields(dir, entity) };
}

// The Designer types a bound form against the app's fields or the task's process context.
// Resolve these from the same frozen export as the scripts, before any target call.
function boundFields(dir, entity) {
  const { dataNamespace, dataCode } = entity;
  if (!dataCode && !dataNamespace) return [];
  const invalid = () => refusal(`${entity.namespace}/${entity.code}: the export lacks a valid field definition for the bound form.`);
  if (typeof dataNamespace !== 'string' || !NAMESPACE.test(dataNamespace) ||
      typeof dataCode !== 'string' || !OBJECT_CODE.test(dataCode)) throw invalid();
  const task = dataCode.startsWith('_process_');
  const code = task ? dataCode.slice('_process_'.length) : dataCode;
  if (!OBJECT_CODE.test(code)) throw invalid();
  let namespace = dataNamespace;
  const file = () => task ? join(dir, templatePath({ namespace, code })) :
    join(dir, 'appViews', 'entities', namespace, `${code}.json`);
  // A moved task may still name its old namespace. Only follow its own namespace
  // when the process there explicitly includes this form.
  if (task && !isFile(file()) && NAMESPACE.test(entity.namespace)) namespace = entity.namespace;
  let owner;
  try { owner = readJson(file()); } catch { throw invalid(); }
  if (owner?.namespace !== namespace || owner.code !== code) throw invalid();
  if (namespace !== dataNamespace && (!Array.isArray(owner.forms) ||
      !owner.forms.some((form) => form?.code === entity.code && !form.widget?.deleted))) throw invalid();
  const fields = task ? (Array.isArray(owner.context) ? owner.context : owner.context?.fields) : owner.fields;
  if (!Array.isArray(fields)) throw invalid();
  return fields;
}

/** A process template of an exported Solution, its scripts from the `.ts` file beside it when there is one; or null. */
export function sourceTemplate(dir, name) {
  const [file, scriptFile] = templatePaths(name).map((path) => join(dir, ...path.split('/')));
  if (!isFile(file)) return null;
  let template;
  try { template = readJson(file); } catch { throw refusal(`${name.namespace}/${name.code}: the export's process file is not JSON.`); }
  if (template?.code !== name.code || template?.namespace !== name.namespace || !template.process || !Array.isArray(template.forms ?? [])) {
    throw refusal(`${name.namespace}/${name.code}: the export's process file names another process or has no scheme.`);
  }
  if (isFile(scriptFile)) template.scripts = readFileSync(scriptFile, 'utf8');
  return { ...name, template };
}

/**
 * A signed-in administrator session of one server: `call(method, path, body, headers)` resolves { status, json, text }.
 * The password goes only into the sign-in request; neither it nor the session cookie is ever returned.
 */
export async function designerSession({ origin, email, password, fetchImpl = fetch, timeoutMs = 180_000 }) {
  const request = (path, options) => fetchImpl(`${origin}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), ...options });
  const signIn = await request('/guard/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: email, email, password }) });
  let body = null;
  try { body = await signIn.json(); } catch { body = null; }
  const cookies = (signIn.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).filter(Boolean);
  if (typeof body?.token === 'string' && body.token && !cookies.some((cookie) => cookie.startsWith('token='))) cookies.push(`token=${body.token}`);
  if (signIn.status >= 300 || !cookies.length) throw refusal(`Signing in to ${origin} as its administrator failed (HTTP ${signIn.status}).`);
  const cookie = cookies.join('; ');
  const call = async (method, path, data, headers = {}) => {
    const response = await request(path, { method, headers: { cookie, ...(data === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data) });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, json, text };
  };
  return { call, origin, fetchImpl, close: async () => { try { await call('POST', '/guard/logout'); } catch { /* best effort */ } } };
}

const ok = (response) => response.status >= 200 && response.status < 300;
const brief = (response) => `HTTP ${response.status}${response.text ? `: ${response.text.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`;
const lockHash = (response) => {
  if (typeof response.json === 'string' && response.json) return response.json;
  const hash = response.json?.hash ?? response.json?.lockHash;
  if (typeof hash === 'string' && hash) return hash;
  return !response.json && /^[A-Za-z0-9_.:-]{8,200}$/.test(response.text?.trim() ?? '') ? response.text.trim() : null;
};
const failed = (name, kind, reason, extra = {}) => ({ object: `${name.namespace}/${name.code}`, kind, status: 'failed', reason, ...extra });
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Locks `base` (its `/lock`), runs `write(hash)` and releases the lock, also when the write throws. The lock hash never
 * leaves here, not even in an answer's text. { locked: false } when the lock was refused; `unreadable` when the server
 * locked but its answer gave no hash (the object may stay locked); else the write's response and whether the release worked.
 */
async function underLock(session, base, write) {
  const lock = await session.call('POST', `${base}/lock`);
  if (!ok(lock)) return { locked: false, status: lock.status };
  const hash = lockHash(lock);
  if (!hash) return { locked: true, unreadable: true, status: lock.status };
  let response = null, unlocked = false, thrown = null;
  try {
    response = await write(hash);
    if (typeof response?.text === 'string' && response.text.includes(hash)) response = { ...response, text: response.text.split(hash).join('[lock]') };
  } catch (error) { thrown = error; } finally {
    const released = await session.call('DELETE', `${base}/lock`, undefined, { 'Lock-Hash': hash }).catch(() => null);
    unlocked = Boolean(released && ok(released));
  }
  // A write that threw is reported with whether the lock was released, and without the hash.
  if (thrown) throw new Error(`${String(thrown?.message ?? thrown).split(hash).join('[lock]')}${unlocked ? '' : `; ${NOT_RELEASED}`}`);
  return { locked: true, response, unlocked };
}
const lockFailure = (held) => held.unreadable
  ? `the target locked it (HTTP ${held.status}) but its answer named no lock this tool can read: it may stay locked until released in the Designer; nothing was written`
  : `the target did not lock it (HTTP ${held.status}): someone may hold it open in the Designer; nothing was written`;
const NOT_RELEASED = 'the target did not confirm the release of its lock: release it in the Designer';

// What a compile reports that would also fail on the server: not warnings, and not a server function the new server
// script defines (the compile types Server.rpc from the functions the target stores, which the new script adds).
function compileErrors(body, descriptor) {
  const list = [...(Array.isArray(body?.errors) ? body.errors : []), ...(Array.isArray(body?.serverErrors) ? body.serverErrors : [])];
  const server = typeof descriptor.serverScripts === 'string' ? descriptor.serverScripts : '';
  return list.filter((error) => error?.level !== 'warning').filter((error) => {
    const fn = /^Property '([A-Za-z_$][\w$]*)' does not exist on type 'RPCMethodList\$server'\.?$/.exec(error?.desc ?? '')?.[1];
    if (!fn) return true;
    const name = escape(fn);
    return !new RegExp(`(function\\s+${name}\\s*\\(|(^|[^\\w$])${name}\\s*=\\s*(async\\s*)?\\()`, 'm').test(server);
  }).map((error) => `${error?.path ?? ''} ${error?.desc ?? ''}`.trim().slice(0, 300));
}

// A task's group filter exports a stable catalogue code. The Designer stores the local group id instead.
// Only recognise an unchanged filter. Never send catalogue placeholders to the Designer or copy a source id.
const GROUP_PREFIX = '$_system_catalogs$';
const GROUP_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const groupIds = (field) => field?.data?.filter?.value?.tf?.groupIds?.const;
// A form without a server (or client) script: the export writes an empty `.ts` file for it, the Designer stores no such
// field. Both mean «no script» (W-457, 24.12.2026: its process was refused over this alone).
const SCRIPTS = ['clientScripts', 'serverScripts'];
const comparable = (descriptor) => descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor)
  ? Object.fromEntries(Object.entries(descriptor).filter(([key, value]) => !(SCRIPTS.includes(key) && (value === '' || value === null || value === undefined)))) : descriptor;
const formDigest = (descriptor) => digest(comparable(descriptor));
async function compareForm(session, source, target) {
  const refs = [];
  for (const [index, field] of (Array.isArray(source?.fields) ? source.fields : []).entries()) {
    const ids = groupIds(field);
    if (!Array.isArray(ids)) continue;
    for (const [slot, value] of ids.entries()) {
      if (typeof value === 'string' && value.startsWith(GROUP_PREFIX)) {
        refs.push({ index, slot, code: value.slice(GROUP_PREFIX.length) });
      }
    }
  }
  if (!refs.length) return { same: formDigest(source) === formDigest(target) };
  const blocked = { same: false, blocked: true };
  if (!Array.isArray(target?.fields)) return blocked;
  const copy = structuredClone(source);
  for (const { index, slot, code } of refs) {
    const local = groupIds(target.fields[index]);
    const id = Array.isArray(local) && local[slot];
    if (!GROUP_UUID.test(code) || typeof id !== 'string' || !GROUP_UUID.test(id)) return blocked;
    const { status, json } = await session.call('GET', `/api/groups/${id}`);
    if (status !== 200 || json?.__id !== id || json.__deletedAt !== null ||
        json.namespace !== '_system_catalogs' || json.code !== code) return blocked;
    groupIds(copy.fields[index])[slot] = id;
  }
  return formDigest(copy) === formDigest(target) ? { same: true } : blocked;
}

/**
 * Publishes one widget of the source export on the target as the Designer does. Checks a missing widget before
 * creating it. Refuses a target widget with an unpublished draft (someone edits it). Returns the result with the versions
 * before and after and whether the target's descriptor now equals the source's (`readback`). `note` is filled as it
 * goes ({ before, writing }), so a caller that catches a throw can still name the version to roll back to.
 */
export async function publishWidget(session, source, { comment, note = {} }) {
  const name = { namespace: source.namespace, code: source.code };
  const path = `/api/widgets/get/${encodeURIComponent(name.namespace)}/${encodeURIComponent(name.code)}`;
  const want = formDigest(source.descriptor);
  let before = await session.call('GET', path), created = false;
  if (before.status === 200 && before.json?.draft === true) {
    note.before = before.json.version;
    return failed(name, 'widget', `the target holds an unpublished draft of it (version ${before.json.version}): someone edits it, or an earlier call created it and stopped; nothing was written`);
  }
  const compared = await compareForm(session, source.descriptor, before.status === 200 ? before.json?.descriptor : null);
  if (compared.blocked) return failed(name, 'widget', 'the form has a catalogue group filter and could not be verified unchanged on the target; nothing was written');
  const { dataFields } = source;
  async function check(id, suffix) {
    const compiled = await session.call('POST', '/api/widgets/compile', { namespace: name.namespace,
      ...(id === undefined ? {} : { id }), descriptor: source.descriptor, dataFields, withWarnings: true });
    const body = compiled.json;
    const diagnostics = (value) => value === null || Array.isArray(value);
    if (compiled.status !== 200 || !diagnostics(body?.errors) || !diagnostics(body?.serverErrors)) {
      return failed(name, 'widget', `compiling it on the target failed (HTTP ${compiled.status}); ${suffix}`, { created });
    }
    const errors = compileErrors(body, source.descriptor);
    if (errors.length) return failed(name, 'widget', `it does not compile on the target; ${suffix}`, { created, errors: errors.slice(0, 20) });
    return null;
  }
  if (before.status === 404) {
    // Create persists an empty draft. Reject broken scripts and missing bindings before that first write.
    const problem = await check(undefined, 'nothing was written.');
    if (problem) return problem;
    const { runtime, version, __deletedAt, ...seed } = source.entity;
    note.writing = true;
    const made = await session.call('POST', '/api/widgets/create', { ...seed, draft: true,
      descriptor: { ...source.descriptor, clientScripts: '/* Client scripts module */\n', serverScripts: '/* Server scripts module */\n' } });
    if (!ok(made)) return failed(name, 'widget', `the target has no such widget and creating it failed (${brief(made)})`);
    created = true;
    note.created = true;
    before = await session.call('GET', path);
  }
  const current = before.json;
  // A widget this call created stays an empty draft when a later step fails, and the next call takes it for someone's.
  const leftDraft = created ? ' The widget was created as an empty draft: delete it in the Designer or publish it there before a retry.' : '';
  if (before.status !== 200 || typeof current?.__id !== 'string') return failed(name, 'widget', `reading it on the target failed (${brief(before)})${leftDraft}`);
  note.before = created ? null : current.version;
  if (!created && compared.same) return { object: `${name.namespace}/${name.code}`, kind: 'widget', status: 'same', version: current.version };
  // Check again with the real ID: the server also resolves dependencies against the stored widget.
  const problem = await check(current.__id, created ? `nothing was published.${leftDraft}` : 'nothing was written.');
  if (problem) return problem;
  note.writing = true;
  const held = await underLock(session, `/api/widgets/${current.__id}`, (hash) => session.call('PUT', `/api/widgets/${current.__id}`, { draft: false, descriptor: source.descriptor, comment,
    hidden: source.entity.hidden ?? current.hidden ?? false, dataFields, withWarnings: true, unpublishOldVersions: false }, { 'Lock-Hash': hash }));
  if (!held.locked || held.unreadable) return failed(name, 'widget', `${lockFailure(held)}.${leftDraft}`, { created });
  if (!ok(held.response)) return failed(name, 'widget', `publishing it failed (${brief(held.response)})${held.unlocked ? '' : `; ${NOT_RELEASED}`}`, { created, before: note.before });
  const after = await session.call('GET', path);
  const now = after.json;
  const readback = held.unlocked && after.status === 200 && now?.__id === current.__id && now.draft === false && (created || now.version > current.version) && formDigest(now.descriptor) === want;
  const differs = after.status === 200 && now?.descriptor ? Object.keys({ ...comparable(now.descriptor), ...comparable(source.descriptor) })
    .filter((key) => digest(now.descriptor[key]) !== digest(source.descriptor[key])).sort() : null;
  return { object: `${name.namespace}/${name.code}`, kind: 'widget', status: 'published', created, before: note.before,
    version: now?.version ?? null, readback: readback ? 'match' : 'differs', ...(readback ? {} : { differs, ...(held.unlocked ? {} : { reason: NOT_RELEASED }) }) };
}

const PARTS = ['process', 'context', 'scripts', 'settings', 'manualRun', 'hideInList'];
const parts = (template) => Object.fromEntries(PARTS.map((key) => [key, template[key] ?? null]));
// Wiki W-553 (28.12.2026): a variable the source deleted is stamped by the target when it stores the deletion (when and by
// whom). The stamps are the server's own, so what two servers hold is compared without them; what is sent is not changed.
const STAMPS = ['__deletedAt', '__deletedBy'];
const unstamped = (context) => Array.isArray(context) ? context.map((field) => field && typeof field === 'object'
  ? Object.fromEntries(Object.entries(field).filter(([key]) => !STAMPS.includes(key))) : field) : context;
const partsDigest = (template) => { const held = parts(template); return digest({ ...held, context: unstamped(held.context) }); };
/** Comments are left out first: a new process carries only a commented-out sample, and nothing is built from it. */
const hasFunctions = (source) => typeof source === 'string'
  && /\bfunction\b|=>/.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1'));
const BUILD_MARK = '// build';
const pins = (forms) => Object.fromEntries((forms ?? []).map((form) => [form.code, form.widget?.version ?? null]));

/**
 * The source widgets of a process template's task forms, read from the export at once, before any call reaches a
 * server (the worker cannot change them in between). Deleted forms are left out. Refuses a form the export lacks.
 */
export function templateForms(dir, source) {
  const out = {};
  for (const form of source.template.forms ?? []) {
    if (form?.widget?.deleted === true) continue;
    if (!OBJECT_CODE.test(form?.code ?? '')) throw refusal(`${source.namespace}/${source.code}: a form of it has no valid code.`);
    const widget = sourceWidget(dir, { namespace: source.namespace, code: form.code });
    if (!widget) throw refusal(`${source.namespace}/${source.code}: its form ${source.namespace}/${form.code} is not in the source export.`);
    out[form.code] = widget;
  }
  return out;
}

/**
 * Publishes one process template of the source export on the target: the same scheme, context, scripts and settings,
 * each task form pinned to the version the target holds now. Every form must already equal the source's form on the
 * target (published by publishWidget or never changed); a form that differs is named and nothing is written. The
 * template must exist on the target (a new one comes by import first, then is published here to pin its forms).
 * It is saved as a draft and then published under one lock, as the Designer does: the target builds the code the process
 * runs from the draft (aiworks#92), so this happens also when the source already equals the target's (no 'same' here);
 * an unchanged script is published twice, first with a mark, because the target may not build it otherwise (aiworks#99).
 * `forms` is templateForms(); `note` as for publishWidget; `draftWait` how long the target may take to show the draft.
 */
export async function publishTemplate(session, source, { comment, forms: sources, note = {}, draftWait = { tries: 30, ms: 1000 } }) {
  const name = { namespace: source.namespace, code: source.code };
  // The Designer finds a published process by its code; a list by namespace pages its answer.
  const found = await session.call('GET', `/api/bpm/templates/public/byCode/${encodeURIComponent(name.namespace)}/${encodeURIComponent(name.code)}`);
  if (found.status === 404) return failed(name, 'process', 'the target has no such published process: import it first, then publish it here to pin its forms');
  if (found.status !== 200 || typeof found.json?.__id !== 'string' || found.json.code !== name.code || found.json.namespace !== name.namespace) {
    return failed(name, 'process', `finding it on the target failed (${brief(found)})`);
  }
  const id = found.json.__id;
  const before = await session.call('GET', `/api/bpm/templates/${id}`);
  const current = before.json;
  if (before.status !== 200 || current?.__id !== id) return failed(name, 'process', `reading it on the target failed (${brief(before)})`);
  note.before = current.version;
  if (current.draft === true) return failed(name, 'process', `the target holds an unpublished draft of it (version ${current.version}): someone edits it, or an earlier call saved it and stopped; publish or discard it in the Designer; nothing was written`);
  const forms = [];
  for (const form of source.template.forms ?? []) {
    if (form?.widget?.deleted === true) { forms.push(form); continue; }
    const wanted = sources?.[form.code];
    if (!wanted) return failed(name, 'process', `its form ${name.namespace}/${form.code} was not read from the source export`);
    const held = await session.call('GET', `/api/widgets/get/${encodeURIComponent(name.namespace)}/${encodeURIComponent(form.code)}`);
    if (held.status !== 200 || held.json?.draft !== false || !Number.isInteger(held.json?.version)) {
      return failed(name, 'process', `its form ${name.namespace}/${form.code} is not published on the target (${held.status === 200 ? 'a draft' : brief(held)}): publish the form first`);
    }
    const compared = await compareForm(session, wanted.descriptor, held.json.descriptor);
    if (compared.blocked) return failed(name, 'process', `its form ${name.namespace}/${form.code} has a catalogue group filter and could not be verified unchanged on the target; nothing was written`);
    if (!compared.same) {
      return failed(name, 'process', `its form ${name.namespace}/${form.code} on the target differs from the source's: publish the form first; nothing was written`);
    }
    forms.push({ ...form, widget: { ...form.widget, draft: false, version: held.json.version } });
  }
  const body = { ...parts({ ...source.template, scripts: source.template.scripts ?? '' }), forms };
  const checked = await session.call('PUT', '/api/bpm/templates/validate', { ...current, ...body });
  const problems = (Array.isArray(checked.json) ? checked.json : Array.isArray(checked.json?.errors) ? checked.json.errors : [])
    .filter((error) => error?.level !== 'warning').map((error) => JSON.stringify(error).slice(0, 300));
  if (!ok(checked) || problems.length) return failed(name, 'process', `the target's check of the scheme failed (${ok(checked) ? `${problems.length} error(s)` : brief(checked)}); nothing was written`, { errors: problems.slice(0, 20) });
  note.writing = true;
  const read = async (accept) => {
    for (let attempt = 0; attempt < draftWait.tries; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, draftWait.ms));
      const now = await session.call('GET', `/api/bpm/templates/${id}`);
      if (now.status === 200 && accept(now.json)) return now;
    }
    return null;
  };
  const bodies = hasFunctions(body.scripts) && current.scripts === body.scripts ? [{ ...body, scripts: `${body.scripts}\n${BUILD_MARK}` }, body] : [body];
  let last = current.version;
  let after = null;
  // The draft first (the target answers 202 and shows it a moment later), then its publication: one lock for all.
  const held = await underLock(session, `/api/bpm/templates/${id}`, async (hash) => {
    let response;
    for (const next of bodies) {
      const saved = await session.call('PUT', `/api/bpm/templates/${id}`, { draft: true, ...next }, { 'Lock-Hash': hash });
      if (!ok(saved)) return { ...saved, stage: 'draft' };
      const wanted = partsDigest(next);
      if (!await read((now) => now?.draft === true && partsDigest(now) === wanted)) return { status: 0, text: '', stage: 'unseen' };
      response = await session.call('PUT', `/api/bpm/templates/${id}`, { draft: false, ...next, comment, protocol: { version: 1 } }, { 'Lock-Hash': hash });
      if (!ok(response)) return response;
      // The publication is answered with 202 too: read it back once the target shows it published.
      const before = last;
      after = await read((now) => now?.draft === false && now.version > before);
      if (!after) return { status: 0, text: '', stage: 'unpublished' };
      last = after.json.version;
      if (next !== body) note.build = last;
    }
    return response;
  });
  if (!held.locked || held.unreadable) return failed(name, 'process', lockFailure(held));
  const released = held.unlocked ? '' : `; ${NOT_RELEASED}`;
  const left = `the draft this call saved stays on the target: ${bodies.length > 1 ? `it carries the comment «${BUILD_MARK}», discard it` : 'publish or discard it'} in the Designer before a retry`;
  if (last > current.version && (held.response?.stage || !ok(held.response))) {
    return failed(name, 'process', `only its build version ${last} was published (the source's script plus the comment «${BUILD_MARK}»); the version with the source's own script was not (${held.response?.stage ? `${held.response.stage}${held.response.status ? `, ${brief(held.response)}` : ''}` : brief(held.response)}): check the Designer for a draft, then publish it again${released}`, { before: current.version, version: last });
  }
  if (held.response?.stage === 'unpublished') return failed(name, 'process', `the target did not show the published version in time: check the Designer before a retry${released}`, { before: current.version });
  if (held.response?.stage === 'draft') return failed(name, 'process', `saving it as a draft failed (${brief(held.response)}); nothing was published; the target may still have stored a draft: check the Designer before a retry${released}`, { before: current.version });
  if (held.response?.stage === 'unseen') return failed(name, 'process', `the target did not show the saved draft in time; nothing was published; ${left}${released}`, { before: current.version });
  if (!ok(held.response)) return failed(name, 'process', `publishing it failed (${brief(held.response)}); ${left}${released}`, { before: current.version });
  const now = after?.json;
  const published = Number.isInteger(now?.version) ? await session.call('GET', `/api/bpm/templates/public/${id}/${now.version}`) : null;
  const same = (template) => Boolean(template) && partsDigest(template) === partsDigest(body) && digest(pins(template.forms)) === digest(pins(forms));
  const readback = held.unlocked && after?.status === 200 && now?.draft === false && now.version > current.version && same(now) && published?.status === 200 && same(published.json);
  return { object: `${name.namespace}/${name.code}`, kind: 'process', status: 'published', before: current.version, version: now?.version ?? null,
    pins: pins(forms), readback: readback ? 'match' : 'differs', ...(held.unlocked ? {} : { reason: NOT_RELEASED }) };
}

/**
 * For verify_transfer on an author target: the processes among `names` whose published version on the target pins a
 * task form to anything but that form's current published version (an import keeps the source's numbers). Each problem
 * names the process and the form; an empty list means every pin is the target's own.
 */
export async function pinProblems(session, names) {
  const problems = [];
  for (const name of names) {
    // The process is in the target's export: a Designer that publishes no version of it is a problem, not a pass.
    const found = await session.call('GET', `/api/bpm/templates/public/byCode/${encodeURIComponent(name.namespace)}/${encodeURIComponent(name.code)}`);
    if (found.status === 404) { problems.push(`${name.namespace}/${name.code}: in the export, but the target's Designer publishes no version of it`); continue; }
    if (found.status !== 200 || found.json?.code !== name.code || found.json?.namespace !== name.namespace || !Array.isArray(found.json?.forms ?? [])) {
      problems.push(`${name.namespace}/${name.code}: could not be read (HTTP ${found.status})`); continue;
    }
    for (const form of found.json.forms ?? []) {
      if (form?.widget?.deleted === true) continue;
      const held = await session.call('GET', `/api/widgets/get/${encodeURIComponent(name.namespace)}/${encodeURIComponent(form?.code ?? '')}`);
      const version = held.status === 200 && held.json?.draft === false ? held.json.version : null;
      if (version === null || form.widget?.version !== version) {
        problems.push(`${name.namespace}/${name.code}: form ${form?.code} pinned at ${form.widget?.version ?? 'none'}, the target publishes ${version ?? 'no version of it'}`);
      }
    }
  }
  return problems;
}

/**
 * Hashes of an exported Solution's files as a Designer publication leaves them comparable with the source: a widget's
 * entity file without `runtime` (each server compiles its own), `version` and the copy of its scripts; a process template
 * without its forms' pinned versions (each server numbers its own; verify_transfer checks them on the target), the stamps
 * of its deleted variables and the copy of its scripts; the widget manifest without history marks. The scripts themselves
 * are the `.ts` files beside them, compared as they are. Path -> sha256; a file that is not JSON is left out (it is then compared as it is).
 */
export function semanticHashes(dir, files) {
  const out = {};
  for (const path of files) {
    const entity = /^widgets\/entities\/[^/]+\/[^/.]+$/.test(path), template = /^processor\/entities\/[^/]+\/template\/[^/]+\.json$/.test(path);
    const manifest = path === 'widgets/manifest.json' || path === 'templates/manifest.json';
    const document = /^templates\/entities\/[^/]+\/[^/]+$/.test(path);
    if (!entity && !template && !manifest && !document) continue;
    let data;
    try { data = readJson(join(dir, ...path.split('/'))); } catch { continue; }
    if (!data || typeof data !== 'object') continue;
    // A copy of the scripts is dropped only when its `.ts` file is there to be compared instead.
    const beside = (suffix) => isFile(join(dir, ...`${path}${suffix}`.split('/')));
    if (entity) {
      const { runtime, version, ...rest } = data; data = rest;
      if (data.descriptor && typeof data.descriptor === 'object') {
        const descriptor = { ...data.descriptor };
        if (beside('.client.ts')) delete descriptor.clientScripts;
        if (beside('.server.ts')) delete descriptor.serverScripts;
        data = { ...data, descriptor };
      }
    }
    if (template && isFile(join(dir, ...path.replace(/\.json$/, '.ts').split('/')))) { const { scripts, ...rest } = data; data = rest; }
    if (template) data = { ...data, ...(data.context === undefined ? {} : { context: unstamped(data.context) }), forms: (data.forms ?? []).map((form) => ({ ...form, widget: form?.widget ? { ...form.widget, version: null } : form?.widget })) };
    // Each server fills its own defaults into a document template's variables: only code, type and list are the template's.
    if (document) data = { name: data.__name, namespace: data.namespace, code: data.code, extension: data.extension, variables: variableShape(data.variables) };
    if (manifest) data = { ...data, entities: (data.entities ?? []).map(({ history, ...rest }) => rest) };
    out[path] = digest(data);
  }
  return out;
}
