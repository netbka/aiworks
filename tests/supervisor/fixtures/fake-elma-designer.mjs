// A stand-in for the platform Designer endpoints designer_publish uses (designer-publish.test.mjs, deploy-tool.test.mjs):
// sign-in, widgets (get, create, compile, lock, publish) and process templates (list, get, validate, lock, publish,
// published copy). In memory; synthetic values only; it contacts no server.
import { randomBytes } from 'node:crypto';

const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const clone = (value) => JSON.parse(JSON.stringify(value));

/**
 * `widgets`: { 'ns/code': { version, draft, descriptor, hidden } }; `templates`: { 'ns/code': { version, draft, process,
 * context, scripts, settings, manualRun, hideInList, forms, runtime } }. `state.compileErrors['ns/code']`, `state.validateErrors`,
 * `state.held` (a set of ids someone holds locked) and `state.mutate(kind, key, stored)` (a server that changes what it
 * stores) shape the answers. `requests` lists every call: { method, path, lockHash, body }.
 */
export function fakeElma({ email = 'admin@example.invalid', password = 'SYNTH-pw-0001', widgets = {}, templates = {}, documents = {} } = {}) {
  const token = `SYNTH-session-${randomBytes(4).toString('hex')}`;
  const state = { widgets: {}, templates: {}, published: {}, locks: {}, held: new Set(), compileErrors: {}, validateErrors: [], mutate: null, documents: clone(documents), files: {}, failDocument: null };
  // `documents`: { code: { __id, __name, namespace, extension, fileName, text, variables } }; the variables of a file are its {$names}.
  const stored = (text) => { const hash = `f-${randomBytes(4).toString('hex')}`; state.files[hash] = text; return hash; };
  for (const item of Object.values(state.documents)) item.hash = stored(item.text);
  for (const [key, value] of Object.entries(widgets)) {
    const [namespace, code] = [key.slice(0, key.lastIndexOf('/')), key.slice(key.lastIndexOf('/') + 1)];
    state.widgets[key] = { __id: `w-${randomBytes(4).toString('hex')}`, namespace, code, hidden: false, draft: false, ...clone(value) };
  }
  for (const [key, value] of Object.entries(templates)) {
    const [namespace, code] = [key.slice(0, key.lastIndexOf('/')), key.slice(key.lastIndexOf('/') + 1)];
    const id = `t-${randomBytes(4).toString('hex')}`;
    state.templates[key] = { __id: id, namespace, code, draft: false, ...clone(value) };
    state.published[`${id}/${value.version}`] = clone(state.templates[key]);
  }
  const requests = [];
  const widgetById = (id) => Object.values(state.widgets).find((item) => item.__id === id);
  const templateById = (id) => Object.values(state.templates).find((item) => item.__id === id);
  const lockFor = (id, hash) => state.locks[id] && state.locks[id] === hash;

  async function fetchImpl(url, options = {}) {
    const { pathname, origin } = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    const headers = options.headers ?? {};
    if (origin === 'https://storage.example.invalid') {
      if (headers.cookie) return json(400, { error: 'a cookie was sent to the storage' });
      if (method === 'PUT') { state.files[pathname.slice(1)] = Buffer.from(options.body).toString('utf8'); return json(200, {}); }
      return new Response(state.files[pathname.slice(1)]);
    }
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
    requests.push({ method, path: pathname, lockHash: headers['Lock-Hash'] ?? null, body });
    if (method === 'POST' && pathname === '/guard/login') {
      if (body?.email !== email || body?.password !== password) return json(401, { error: 'bad credentials' });
      return json(200, { token }, { 'set-cookie': `token=${token}; Path=/; HttpOnly` });
    }
    if (!String(headers.cookie ?? '').includes(`token=${token}`)) return json(401, { error: 'no session' });
    if (method === 'POST' && pathname === '/guard/logout') return json(200, {});
    let m;
    const paper = (id) => Object.values(state.documents).find((item) => item.__id === id);
    const row = (item) => ({ __id: item.__id, code: item.code, __name: item.__name, namespace: item.namespace, extension: item.extension, fileId: `file-${item.__id}`, variables: clone(item.variables) });
    if (method === 'GET' && (m = /^\/api\/templater\/doctemplates\/bynamespace\/([^/]+)$/.exec(pathname))) return json(200, Object.values(state.documents).filter((item) => item.namespace === m[1]).map(row));
    if (method === 'PUT' && pathname === '/api/templater/doctemplates/parse') {
      return json(200, { variables: Object.fromEntries([...state.files[body.hash].matchAll(/\{\$(\w+)\}/g)].map((hit) => [`$${hit[1]}`, 'simple'])) });
    }
    if ((m = /^\/api\/templater\/doctemplates\/([^/]+)$/.exec(pathname)) && paper(m[1])) {
      const item = paper(m[1]);
      if (method === 'GET') return json(200, row(item));
      if (state.failDocument === item.code && state.files[body.file_hash] !== item.text) return json(500, { error: 'refused' });
      Object.assign(item, { __name: body.name, fileName: body.file_name, hash: body.file_hash, variables: clone(body.variables) });
      return json(200, {});
    }
    if (method === 'GET' && pathname === '/api/disk/files/putlink') { const hash = stored(''); return json(200, { hash, link: `https://storage.example.invalid/${hash}` }); }
    if (method === 'GET' && (m = /^\/api\/disk\/files\/([^/]+)\/getlink$/.exec(pathname))) return json(200, { link: `https://storage.example.invalid/${m[1]}` });
    if (method === 'GET' && (m = /^\/api\/disk\/files\/file-(.+)$/.exec(pathname))) {
      const item = paper(m[1]);
      return json(200, { __name: item.fileName, hash: item.hash, size: Buffer.byteLength(state.files[item.hash]) });
    }
    if (method === 'GET' && (m = /^\/api\/widgets\/get\/([^/]+)\/([^/]+)$/.exec(pathname))) {
      const item = state.widgets[`${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`];
      return item ? json(200, clone(item)) : json(404, { error: 'not found' });
    }
    if (method === 'POST' && pathname === '/api/widgets/create') {
      const key = `${body.namespace}/${body.code}`;
      if (state.widgets[key]) return json(409, { error: 'exists' });
      state.widgets[key] = { __id: `w-${randomBytes(4).toString('hex')}`, namespace: body.namespace, code: body.code, version: 1, draft: true, hidden: body.hidden ?? false, descriptor: clone(body.descriptor) };
      return json(201, clone(state.widgets[key]));
    }
    if (method === 'POST' && pathname === '/api/widgets/compile') {
      const item = Object.values(state.widgets).find((widget) => widget.__id === body.id);
      return json(200, { errors: state.compileErrors[`${item?.namespace}/${item?.code}`] ?? null, serverErrors: null, clientScripts: '', serverScripts: '', fnDeclarations: [], serverFnDeclarations: [] });
    }
    if ((m = /^\/api\/(widgets|bpm\/templates)\/([^/]+)\/lock$/.exec(pathname))) {
      const id = m[2];
      if (!(m[1] === 'widgets' ? widgetById(id) : templateById(id))) return json(404, {});
      if (method === 'POST') {
        if (state.held.has(id) || state.locks[id]) return json(409, { error: 'locked' });
        state.locks[id] = `SYNTH-lock-${randomBytes(6).toString('hex')}`;
        return json(200, state.locks[id]);
      }
      if (method === 'DELETE') { if (!lockFor(id, headers['Lock-Hash'])) return json(409, {}); delete state.locks[id]; return json(200, {}); }
    }
    if (method === 'PUT' && (m = /^\/api\/widgets\/([^/]+)$/.exec(pathname))) {
      const item = widgetById(m[1]);
      if (!item) return json(404, {});
      if (!lockFor(item.__id, headers['Lock-Hash'])) return json(409, { error: 'lock' });
      item.version = item.draft && item.version === 1 && !item.everPublished ? 1 : item.version + 1;
      item.everPublished = true;
      item.draft = body.draft;
      item.descriptor = clone(body.descriptor);
      item.hidden = body.hidden;
      state.mutate?.('widget', `${item.namespace}/${item.code}`, item);
      return json(200, { widget: { version: item.version, draft: item.draft } });
    }
    if (method === 'GET' && (m = /^\/api\/bpm\/templates\/public\/byCode\/([^/]+)\/([^/]+)$/.exec(pathname))) {
      const item = state.templates[`${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`];
      const copy = item && state.published[`${item.__id}/${item.version}`];
      return copy ? json(200, clone(copy)) : json(404, {});
    }
    if (method === 'PUT' && pathname === '/api/bpm/templates/validate') return json(200, { errors: state.validateErrors });
    if (method === 'GET' && (m = /^\/api\/bpm\/templates\/public\/([^/]+)\/(\d+)$/.exec(pathname))) {
      const copy = state.published[`${m[1]}/${m[2]}`];
      return copy ? json(200, clone(copy)) : json(404, {});
    }
    if ((m = /^\/api\/bpm\/templates\/([^/]+)$/.exec(pathname))) {
      const item = templateById(m[1]);
      if (!item) return json(404, {});
      if (method === 'GET') return json(200, clone(item));
      if (method === 'PUT') {
        if (!lockFor(item.__id, headers['Lock-Hash'])) return json(409, { error: 'lock' });
        // Like the platform, it stamps a variable whose deletion it stores (W-553).
        const stamp = { __deletedAt: '2026-12-28T12:50:30Z', __deletedBy: 'SYNTH-admin' };
        if (Array.isArray(body.context)) body.context = body.context.map((field) => (field.deleted ? { ...field, ...stamp } : field));
        for (const key of ['process', 'context', 'scripts', 'settings', 'manualRun', 'hideInList', 'forms']) item[key] = clone(body[key]);
        // Like the platform, it builds the code a process runs (`runtime`) only from a saved draft: a publication straight
        // from the published state keeps the old code (aiworks#92), and so does a script equal to the published one (aiworks#99).
        if (body.draft === true) { item.draft = true; item.built = item.scripts; return json(202, { version: item.version }); }
        if (item.draft && item.built !== state.published[`${item.__id}/${item.version}`]?.scripts) item.runtime = item.built;
        item.draft = false;
        item.version += 1;
        state.mutate?.('process', `${item.namespace}/${item.code}`, item);
        state.published[`${item.__id}/${item.version}`] = clone(item);
        return json(202, { version: item.version });
      }
    }
    return json(404, { error: `no fake route ${method} ${pathname}` });
  }
  return { fetch: fetchImpl, state, requests, email, password, token };
}
