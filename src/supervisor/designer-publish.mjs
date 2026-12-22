// Designer publishing for the deploy tools (deploy-tool.mjs `designer_publish`). Wiki package 164 (22.12.2026): TEST and
// PROD hold the contracts Solution as its author, where the import refuses a changed form («collision») or skips it, and a
// process template imported from DEV2 pins its task forms to DEV2's version numbers (DEV2's contract process pins the
// director's form at 11 while TEST holds 8, and two other forms at 2 where TEST holds 3: an older TEST form, silently).
// So a form or screen is written here the way the Designer writes it — sign in as the tier's administrator, compile on the
// target, lock, PUT the descriptor as published, unlock — and a process template is published with each form pinned to
// the version the target holds now, after that form was checked to equal the source's. Everything is taken from this
// run's export of the source server, never typed by the worker, and read back after the write.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const refusal = (message) => Object.assign(new Error(message), { refusal: true });
const stable = (value) => value && typeof value === 'object'
  ? Array.isArray(value) ? value.map(stable) : Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
  : value;
/** sha256 of a value with its object keys sorted: what two servers hold is compared by it. */
export const digest = (value) => createHash('sha256').update(JSON.stringify(stable(value) ?? null)).digest('hex');

const NAMESPACE = /^[A-Za-z0-9_]{1,64}(\.[A-Za-z0-9_]{1,64}){0,3}$/;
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
  return { ...name, entity, descriptor };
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
  return { call, close: async () => { try { await call('POST', '/guard/logout'); } catch { /* best effort */ } } };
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

// What a compile reports that would also fail on the server: not warnings, and not a server function the new server
// script defines (the compile types Server.rpc from the functions the target stores, which the new script adds).
function compileErrors(body, descriptor) {
  const list = [...(Array.isArray(body?.errors) ? body.errors : []), ...(Array.isArray(body?.serverErrors) ? body.serverErrors : [])];
  const server = typeof descriptor.serverScripts === 'string' ? descriptor.serverScripts : '';
  return list.filter((error) => error?.level !== 'warning').filter((error) => {
    const fn = /^Property '([A-Za-z_$][\w$]*)' does not exist on type 'RPCMethodList\$server'\.?$/.exec(error?.desc ?? '')?.[1];
    return !(fn && new RegExp(`(function\\s+${fn}\\s*\\(|\\b${fn}\\s*=\\s*(async\\s*)?\\()`).test(server));
  }).map((error) => `${error?.path ?? ''} ${error?.desc ?? ''}`.trim().slice(0, 300));
}

/**
 * Publishes one widget of the source export on the target as the Designer does. Creates it first when the target has
 * none. Refuses a target widget with an unpublished draft (someone edits it). Returns the result with the versions
 * before and after and whether the target's descriptor now equals the source's (`readback`).
 */
export async function publishWidget(session, source, { comment }) {
  const name = { namespace: source.namespace, code: source.code };
  const path = `/api/widgets/get/${encodeURIComponent(name.namespace)}/${encodeURIComponent(name.code)}`;
  const want = digest(source.descriptor);
  let before = await session.call('GET', path), created = false;
  if (before.status === 404) {
    const { runtime, version, __deletedAt, ...seed } = source.entity;
    const made = await session.call('POST', '/api/widgets/create', { ...seed, draft: true,
      descriptor: { ...source.descriptor, clientScripts: '/* Client scripts module */\n', serverScripts: '/* Server scripts module */\n' } });
    if (!ok(made)) return failed(name, 'widget', `the target has no such widget and creating it failed (${brief(made)})`);
    created = true;
    before = await session.call('GET', path);
  }
  const current = before.json;
  if (before.status !== 200 || typeof current?.__id !== 'string') return failed(name, 'widget', `reading it on the target failed (${brief(before)})`);
  if (!created && current.draft === true) return failed(name, 'widget', `the target holds an unpublished draft of it (version ${current.version}): someone edits it; nothing was written`);
  if (!created && digest(current.descriptor) === want) return { object: `${name.namespace}/${name.code}`, kind: 'widget', status: 'same', version: current.version };
  const compiled = await session.call('POST', '/api/widgets/compile', { namespace: name.namespace, id: current.__id, descriptor: source.descriptor, dataFields: [], withWarnings: true });
  if (compiled.status !== 200 || !compiled.json || typeof compiled.json !== 'object') return failed(name, 'widget', `compiling it on the target failed (${brief(compiled)}); nothing was written`, { created });
  const errors = compileErrors(compiled.json, source.descriptor);
  if (errors.length) return failed(name, 'widget', 'it does not compile on the target; nothing was written', { created, errors: errors.slice(0, 20) });
  const lock = await session.call('POST', `/api/widgets/${current.__id}/lock`);
  const hash = ok(lock) ? lockHash(lock) : null;
  if (!hash) return failed(name, 'widget', `the target did not lock it (${brief(lock)}): someone may hold it open in the Designer; nothing was written`, { created });
  let put;
  try {
    put = await session.call('PUT', `/api/widgets/${current.__id}`, { draft: false, descriptor: source.descriptor, comment, hidden: source.entity.hidden ?? current.hidden ?? false,
      dataFields: [], withWarnings: true, unpublishOldVersions: false }, { 'Lock-Hash': hash });
  } finally {
    await session.call('DELETE', `/api/widgets/${current.__id}/lock`, undefined, { 'Lock-Hash': hash }).catch(() => null);
  }
  if (!ok(put)) return failed(name, 'widget', `publishing it failed (${brief(put)})`, { created, before: created ? null : current.version });
  const after = await session.call('GET', path);
  const now = after.json;
  const readback = after.status === 200 && now?.__id === current.__id && now.draft === false && (created || now.version > current.version) && digest(now.descriptor) === want;
  const differs = after.status === 200 && now?.descriptor ? Object.keys({ ...now.descriptor, ...source.descriptor })
    .filter((key) => digest(now.descriptor[key]) !== digest(source.descriptor[key])).sort() : null;
  return { object: `${name.namespace}/${name.code}`, kind: 'widget', status: 'published', created, before: created ? null : current.version,
    version: now?.version ?? null, readback: readback ? 'match' : 'differs', ...(readback ? {} : { differs }) };
}

const PARTS = ['process', 'context', 'scripts', 'settings', 'manualRun', 'hideInList'];
const parts = (template) => Object.fromEntries(PARTS.map((key) => [key, template[key] ?? null]));
const pins = (forms) => Object.fromEntries((forms ?? []).map((form) => [form.code, form.widget?.version ?? null]));
const listOf = (json) => Array.isArray(json) ? json : Array.isArray(json?.result) ? json.result : Array.isArray(json?.items) ? json.items : [];

/**
 * Publishes one process template of the source export on the target: the same scheme, context, scripts and settings,
 * each task form pinned to the version the target holds now. Every form must already equal the source's form on the
 * target (published by publishWidget or never changed); a form that differs is named and nothing is written. The
 * template must exist on the target (a new one comes by import first, then is published here to pin its forms).
 */
export async function publishTemplate(session, source, { comment, sourceDir }) {
  const name = { namespace: source.namespace, code: source.code };
  const listed = await session.call('GET', `/api/bpm/templates?namespace=${encodeURIComponent(name.namespace)}&size=1000`);
  if (listed.status !== 200) return failed(name, 'process', `listing the target's processes failed (${brief(listed)})`);
  const found = listOf(listed.json).filter((item) => item?.code === name.code && (item.namespace ?? name.namespace) === name.namespace);
  if (found.length !== 1 || typeof found[0].__id !== 'string') {
    return failed(name, 'process', found.length ? 'the target lists it more than once' : 'the target has no such process: import it first, then publish it here to pin its forms');
  }
  const id = found[0].__id;
  const before = await session.call('GET', `/api/bpm/templates/${id}`);
  const current = before.json;
  if (before.status !== 200 || current?.__id !== id) return failed(name, 'process', `reading it on the target failed (${brief(before)})`);
  if (current.draft === true) return failed(name, 'process', `the target holds an unpublished draft of it (version ${current.version}): someone edits it; nothing was written`);
  const forms = [];
  for (const form of source.template.forms ?? []) {
    if (form?.widget?.deleted === true) { forms.push(form); continue; }
    const formName = { namespace: name.namespace, code: form?.code };
    if (!OBJECT_CODE.test(formName.code ?? '')) return failed(name, 'process', 'a form of it has no valid code');
    const wanted = sourceWidget(sourceDir, formName);
    if (!wanted) return failed(name, 'process', `its form ${formName.namespace}/${formName.code} is not in the source export`);
    const held = await session.call('GET', `/api/widgets/get/${encodeURIComponent(formName.namespace)}/${encodeURIComponent(formName.code)}`);
    if (held.status !== 200 || held.json?.draft !== false || !Number.isInteger(held.json?.version)) {
      return failed(name, 'process', `its form ${formName.namespace}/${formName.code} is not published on the target (${held.status === 200 ? 'a draft' : brief(held)}): publish the form first`);
    }
    if (digest(held.json.descriptor) !== digest(wanted.descriptor)) {
      return failed(name, 'process', `its form ${formName.namespace}/${formName.code} on the target differs from the source's: publish the form first; nothing was written`);
    }
    forms.push({ ...form, widget: { ...form.widget, draft: false, version: held.json.version } });
  }
  const body = { ...parts({ ...source.template, scripts: source.template.scripts ?? '' }), forms };
  const withoutPins = (list) => (list ?? []).map(({ widget, ...rest }) => rest);
  if (digest(parts(current)) === digest(parts(body)) && digest(pins(current.forms)) === digest(pins(forms)) && digest(withoutPins(current.forms)) === digest(withoutPins(forms))) {
    return { object: `${name.namespace}/${name.code}`, kind: 'process', status: 'same', version: current.version };
  }
  const checked = await session.call('PUT', '/api/bpm/templates/validate', { ...current, ...body });
  const problems = (Array.isArray(checked.json) ? checked.json : Array.isArray(checked.json?.errors) ? checked.json.errors : [])
    .filter((error) => error?.level !== 'warning').map((error) => JSON.stringify(error).slice(0, 300));
  if (!ok(checked) || problems.length) return failed(name, 'process', `the target's check of the scheme failed (${ok(checked) ? `${problems.length} error(s)` : brief(checked)}); nothing was written`, { errors: problems.slice(0, 20) });
  const lock = await session.call('POST', `/api/bpm/templates/${id}/lock`);
  const hash = ok(lock) ? lockHash(lock) : null;
  if (!hash) return failed(name, 'process', `the target did not lock it (${brief(lock)}): someone may hold it open in the Designer; nothing was written`);
  let put;
  try {
    put = await session.call('PUT', `/api/bpm/templates/${id}`, { draft: false, ...body, comment, protocol: { version: 1 } }, { 'Lock-Hash': hash });
  } finally {
    await session.call('DELETE', `/api/bpm/templates/${id}/lock`, undefined, { 'Lock-Hash': hash }).catch(() => null);
  }
  if (!ok(put)) return failed(name, 'process', `publishing it failed (${brief(put)})`, { before: current.version });
  const after = await session.call('GET', `/api/bpm/templates/${id}`);
  const now = after.json;
  const published = Number.isInteger(now?.version) ? await session.call('GET', `/api/bpm/templates/public/${id}/${now.version}`) : null;
  const same = (template) => Boolean(template) && digest(parts(template)) === digest(parts(body)) && digest(pins(template.forms)) === digest(pins(forms));
  const readback = after.status === 200 && now?.draft === false && now.version > current.version && same(now) && published?.status === 200 && same(published.json);
  return { object: `${name.namespace}/${name.code}`, kind: 'process', status: 'published', before: current.version, version: now?.version ?? null,
    pins: pins(forms), readback: readback ? 'match' : 'differs' };
}

/**
 * Hashes of an exported Solution's files as a Designer publication leaves them comparable with the source: a widget's
 * entity file without `runtime` (each server compiles its own) and `version`; a process template without its forms'
 * pinned versions (each server numbers its own); the widget manifest without history marks. Path -> sha256; a file that
 * is not JSON is left out (it is then compared as it is).
 */
export function semanticHashes(dir, files) {
  const out = {};
  for (const path of files) {
    const entity = /^widgets\/entities\/[^/]+\/[^/.]+$/.test(path), template = /^processor\/entities\/[^/]+\/template\/[^/]+\.json$/.test(path);
    const manifest = path === 'widgets/manifest.json';
    if (!entity && !template && !manifest) continue;
    let data;
    try { data = readJson(join(dir, ...path.split('/'))); } catch { continue; }
    if (!data || typeof data !== 'object') continue;
    if (entity) { const { runtime, version, ...rest } = data; data = rest; }
    if (template) data = { ...data, forms: (data.forms ?? []).map((form) => ({ ...form, widget: form?.widget ? { ...form.widget, version: null } : form?.widget })) };
    if (manifest) data = { ...data, entities: (data.entities ?? []).map(({ history, ...rest }) => rest) };
    out[path] = digest(data);
  }
  return out;
}
