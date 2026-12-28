// Designer publishing (designer-publish.mjs): a widget is compiled on the target, locked, published and read back; a
// process template is published with its forms pinned to the target's own versions, only after every form equals the
// source's there. A fake ELMA Designer API; synthetic values; no server is contacted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { designerSession, digest, objectName, publishTemplate, publishWidget, semanticHashes, sourceTemplate, sourceWidget, templateForms } from '../../src/supervisor/designer-publish.mjs';
import { fakeElma } from './fixtures/fake-elma-designer.mjs';

const NS = 'contract_management.contracts';
const descriptor = (label, script = '/* client */\n') => ({ template: { id: 't', descriptor: 'item-form', values: { label } }, fields: [], clientScripts: script, serverScripts: '/* Server scripts module */\n' });

/** A source export folder holding the given widgets and templates, as the packer lays them out. */
function exportFolder(t, { widgets = {}, templates = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-designer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  for (const [key, value] of Object.entries(widgets)) {
    const { namespace, code } = objectName(key);
    const { clientScripts, serverScripts, ...rest } = value.descriptor;
    // The JSON copy of the scripts lags on purpose: the .ts files are the source.
    put(`widgets/entities/${namespace}/${code}`, JSON.stringify({ namespace, code, __name: code, version: 1, hidden: false, runtime: { version: 1, clientScripts: 'compiled' },
      dataNamespace: value.dataNamespace, dataCode: value.dataCode,
      descriptor: { ...rest, clientScripts: 'stale copy', serverScripts: 'stale copy' } }, null, 2));
    put(`widgets/entities/${namespace}/${code}.client.ts`, clientScripts);
    put(`widgets/entities/${namespace}/${code}.server.ts`, serverScripts);
  }
  for (const [key, value] of Object.entries(templates)) {
    const { namespace, code } = objectName(key);
    const { ts, ...template } = value;
    put(`processor/entities/${namespace}/template/${code}.json`, JSON.stringify({ namespace, code, ...template }, null, 2));
    if (ts !== undefined) put(`processor/entities/${namespace}/template/${code}.ts`, ts);
  }
  return dir;
}

const signedIn = async (elma) => designerSession({ origin: 'https://test.example.invalid', email: elma.email, password: elma.password, fetchImpl: elma.fetch });

test('a bound form is compiled and published with the same exported fields, never a guessed context', async (t) => {
  const app = [{ code: 'amount' }], context = [{ code: 'decision' }];
  const bound = (dataNamespace, dataCode) => ({ dataNamespace, dataCode, descriptor: descriptor('new') });
  const dir = exportFolder(t, { widgets: {
    [`${NS}/create`]: bound('sample', 'items'),
    [`${NS}/task`]: bound(NS, '_process_review'),
    [`${NS}/moved`]: bound('old', '_process_review'),
    [`${NS}/other`]: bound('old', '_process_review'),
    [`${NS}/missing`]: bound('sample', 'absent'),
    [`${NS}/unsafe`]: bound('../outside', 'items')
  }, templates: { [`${NS}/review`]: { context, forms: [{ code: 'task' }, { code: 'moved' }] } } });
  const folder = join(dir, 'appViews', 'entities', 'sample');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'items.json'), JSON.stringify({ namespace: 'sample', code: 'items', fields: app }));
  const source = (code) => sourceWidget(dir, { namespace: NS, code });
  for (const code of ['missing', 'other', 'unsafe']) assert.throws(() => source(code), /field definition/);
  for (const [code, fields] of [['create', app], ['task', context], ['moved', context]]) {
    const elma = fakeElma();
    const result = await publishWidget(await signedIn(elma), source(code), { comment: 'bound' });
    assert.equal(result.readback, 'match');
    const calls = elma.requests.filter((r) => r.path === '/api/widgets/compile' || r.method === 'PUT');
    assert.deepEqual(calls.map((r) => r.body.dataFields), [fields, fields, fields]);
    assert.equal(Object.hasOwn(calls[0].body, 'id'), false);
    assert.equal(calls[1].body.id, elma.state.widgets[`${NS}/${code}`].__id);
  }
});

test('names, source files and sign-in: the .ts files are the scripts, the password goes only to the sign-in', async (t) => {
  assert.deepEqual(objectName(`${NS}/form_e00a8f8e-afe1-4f4a-a877-c26b4c1c6784`), { namespace: NS, code: 'form_e00a8f8e-afe1-4f4a-a877-c26b4c1c6784' });
  assert.deepEqual(objectName('ext_ab4e8797-6ecc-4134-bda9-0e6f16afd05a/OnlyOfficeWidget'), { namespace: 'ext_ab4e8797-6ecc-4134-bda9-0e6f16afd05a', code: 'OnlyOfficeWidget' });
  for (const bad of ['create_form', '/create_form', `${NS}/`, `${NS}/../x`, 'a b/c', `${NS}/form/x`, '-ext/x', 'a..b/x', 7]) assert.equal(objectName(bad), null, String(bad));
  const dir = exportFolder(t, { widgets: { [`${NS}/create_form`]: { descriptor: descriptor('new', '/* client v2 */\n') } } });
  const source = sourceWidget(dir, objectName(`${NS}/create_form`));
  assert.equal(source.descriptor.clientScripts, '/* client v2 */\n');
  assert.equal(sourceWidget(dir, objectName(`${NS}/view_form`)), null);
  assert.equal(sourceTemplate(dir, objectName(`${NS}/contract_processing`)), null);
  const elma = fakeElma();
  await assert.rejects(designerSession({ origin: 'https://test.example.invalid', email: elma.email, password: 'wrong-pw-0001', fetchImpl: elma.fetch }),
    (error) => error.refusal && /administrator failed \(HTTP 401\)/.test(error.message) && !error.message.includes('wrong-pw'));
  const session = await signedIn(elma);
  await session.call('GET', `/api/widgets/get/${NS}/create_form`);
  await session.close();
  assert.equal(elma.requests.filter((request) => JSON.stringify(request.body ?? '').includes(elma.password)).map((request) => request.path).join(), '/guard/login');
});

test('a changed widget is compiled, locked, published under the lock and read back; an equal one is left alone', async (t) => {
  const dir = exportFolder(t, { widgets: { [`${NS}/create_form`]: { descriptor: descriptor('new') }, [`${NS}/view_form`]: { descriptor: descriptor('same') } } });
  const elma = fakeElma({ widgets: { [`${NS}/create_form`]: { version: 7, descriptor: descriptor('old') }, [`${NS}/view_form`]: { version: 3, descriptor: descriptor('same') } } });
  const session = await signedIn(elma);
  const result = await publishWidget(session, sourceWidget(dir, objectName(`${NS}/create_form`)), { comment: 'W-477' });
  assert.deepEqual({ status: result.status, before: result.before, version: result.version, readback: result.readback }, { status: 'published', before: 7, version: 8, readback: 'match' });
  assert.equal(digest(elma.state.widgets[`${NS}/create_form`].descriptor), digest(descriptor('new')));
  const calls = elma.requests.filter((request) => request.path !== '/guard/login').map((request) => `${request.method} ${request.path.replace(/w-[0-9a-f]+/, 'ID')}`);
  assert.deepEqual(calls, [`GET /api/widgets/get/${NS}/create_form`, 'POST /api/widgets/compile', 'POST /api/widgets/ID/lock', 'PUT /api/widgets/ID', 'DELETE /api/widgets/ID/lock', `GET /api/widgets/get/${NS}/create_form`]);
  const put = elma.requests.find((request) => request.method === 'PUT');
  assert.ok(put.lockHash && put.body.draft === false && put.body.comment === 'W-477' && put.body.unpublishOldVersions === false);
  assert.equal(Object.keys(elma.state.locks).length, 0, 'the lock is released');
  const same = await publishWidget(session, sourceWidget(dir, objectName(`${NS}/view_form`)), { comment: 'W-477' });
  assert.deepEqual({ status: same.status, version: same.version }, { status: 'same', version: 3 });
  assert.equal(elma.requests.filter((request) => request.method === 'PUT').length, 1, 'nothing written for the equal widget');
});

test('a widget is not written over a draft, a compile error or a lock someone holds; an absent one is created; a server that stores otherwise is named', async (t) => {
  const dir = exportFolder(t, { widgets: { [`${NS}/a`]: { descriptor: descriptor('new') }, [`${NS}/b`]: { descriptor: descriptor('new') }, [`${NS}/c`]: { descriptor: descriptor('new') },
    [`${NS}/d`]: { descriptor: descriptor('new', 'const x = await Server.rpc.loadRows();\n') }, [`${NS}/e`]: { descriptor: descriptor('new') }, [`${NS}/f`]: { descriptor: descriptor('new') } } });
  const elma = fakeElma({ widgets: { [`${NS}/a`]: { version: 4, draft: true, descriptor: descriptor('someone') }, [`${NS}/b`]: { version: 2, descriptor: descriptor('old') },
    [`${NS}/c`]: { version: 2, descriptor: descriptor('old') }, [`${NS}/d`]: { version: 2, descriptor: descriptor('old') }, [`${NS}/f`]: { version: 2, descriptor: descriptor('old') } } });
  elma.state.compileErrors[`${NS}/b`] = [{ path: '/client.ts', desc: "Property 'amount' does not exist on type 'Context'.", level: 'error' }];
  elma.state.held.add(elma.state.widgets[`${NS}/c`].__id);
  elma.state.compileErrors[`${NS}/d`] = [{ path: '/client.ts', desc: "Property 'missing' does not exist on type 'RPCMethodList$server'.", level: 'error' }, { desc: 'unused', level: 'warning' }];
  const session = await signedIn(elma);
  const run = (code) => publishWidget(session, sourceWidget(dir, objectName(`${NS}/${code}`)), { comment: 'W-477' });
  const draft = await run('a');
  assert.match(draft.reason, /unpublished draft[\s\S]*nothing was written/);
  const broken = await run('b');
  assert.equal(broken.status, 'failed');
  assert.deepEqual(broken.errors, ["/client.ts Property 'amount' does not exist on type 'Context'."]);
  assert.match((await run('c')).reason, /did not lock it/);
  // A server function the new script does not define is a real error; the warning is not.
  const rpc = await run('d');
  assert.deepEqual(rpc.errors, ["/client.ts Property 'missing' does not exist on type 'RPCMethodList$server'."]);
  assert.equal(elma.requests.filter((request) => request.method === 'PUT').length, 0, 'nothing written');
  // A new form used to leave a draft behind on a compile error and block the next transfer.
  const requestsBefore = elma.requests.length;
  const note = {};
  const rejected = await publishWidget({
    async call(method, path, ...args) {
      if (path === '/api/widgets/compile') return { status: 200, json: { errors: null, serverErrors: [{ desc: 'missing field' }] } };
      return session.call(method, path, ...args);
    }
  }, sourceWidget(dir, objectName(`${NS}/e`)), { comment: 'preflight', note });
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.created, false);
  assert.equal(note.writing, undefined);
  assert.deepEqual(elma.requests.slice(requestsBefore).map(({ method }) => method), ['GET']);
  assert.equal(elma.state.widgets[`${NS}/e`], undefined);
  const created = await run('e');
  assert.deepEqual({ status: created.status, created: created.created, readback: created.readback }, { status: 'published', created: true, readback: 'match' });
  elma.state.mutate = (kind, key, stored) => { stored.descriptor = { ...stored.descriptor, fields: [{ code: 'added' }] }; };
  const changed = await run('f');
  assert.deepEqual({ status: changed.status, readback: changed.readback, differs: changed.differs }, { status: 'published', readback: 'differs', differs: ['fields'] });
});

test('a portable group filter can only reuse a proven, unchanged local group and form', async () => {
  const code = '00000000-1111-4222-8333-444444444444', id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const field = (ref) => ({ data: { filter: { value: { tf: { groupIds: { const: [ref] } } } } } });
  const original = { ...descriptor('legal'), fields: [field('$_system_catalogs$' + code)] };
  const form = { namespace: NS, code: 'legal', descriptor: original };
  const group = { __id: id, namespace: '_system_catalogs', code, __deletedAt: null };
  const published = { __id: 'widget', draft: false, version: 7, descriptor: { ...original, fields: [field(id)] } };
  const process = { namespace: NS, code: 'review', template: { forms: [{ code: 'legal', widget: { version: 1, draft: false } }] } };
  const routes = {
    [`/api/bpm/templates/public/byCode/${NS}/review`]: { __id: 'process', namespace: NS, code: 'review' },
    '/api/bpm/templates/process': { __id: 'process', draft: false, version: 4, scripts: '',
      forms: [{ code: 'legal', widget: { version: 7, draft: false } }] },
    [`/api/widgets/get/${NS}/legal`]: published,
    [`/api/groups/${id}`]: group,
  };
  // The scheme check is the first call after the forms were accepted: it answers 503 here, so nothing is written.
  const session = { async call(method, path) {
    if (method === 'PUT' && path === '/api/bpm/templates/validate') return { status: 503, text: '' };
    assert.equal(method, 'GET');
    assert.ok(Object.hasOwn(routes, path));
    return routes[path] ? { status: 200, json: routes[path] } : { status: 404 };
  } };
  const check = async (expected) => {
    assert.equal((await publishWidget(session, form, {})).status, expected);
    const process_ = await publishTemplate(session, process, { forms: { legal: form } });
    assert.equal(process_.status, 'failed');
    if (expected === 'same') assert.match(process_.reason, /check of the scheme failed/, 'its forms were accepted');
    else assert.doesNotMatch(process_.reason, /check of the scheme/);
    assert.deepEqual(original.fields, [field('$_system_catalogs$' + code)]);
  };
  await check('same');
  for (const patch of [{ code: id }, { namespace: 'elsewhere' }, { __id: code }, { __deletedAt: 'yesterday' }]) {
    routes[`/api/groups/${id}`] = { ...group, ...patch };
    await check('failed');
  }
  routes[`/api/groups/${id}`] = null;
  await check('failed');
  routes[`/api/groups/${id}`] = group;
  published.descriptor.clientScripts = 'changed';
  await check('failed');
  published.descriptor.fields = [field('../wrong')];
  await check('failed');
  routes[`/api/widgets/get/${NS}/legal`] = null;
  await check('failed');
});

test('a process is published with its forms pinned to the target\'s versions, and only when every form equals the source\'s there', async (t) => {
  const forms = [{ code: 'form_1', name: 'Согласовать', content: { x: 1 }, widget: { draft: false, deleted: false, version: 11 } },
    { code: 'form_2', name: 'Исправить', content: { x: 2 }, widget: { draft: false, deleted: false, version: 2 } }];
  const source = { process: { items: { a: 1 } }, context: { amount: { type: 'MONEY' } }, scripts: 'async function next() {}', settings: { logged: true }, manualRun: false, hideInList: false, forms };
  const dir = exportFolder(t, { widgets: { [`${NS}/form_1`]: { descriptor: descriptor('director, required') }, [`${NS}/form_2`]: { descriptor: descriptor('fix') } },
    // The JSON copy of the scripts lags on purpose: the .ts file is the source.
    templates: { [`${NS}/contract_processing`]: { ...source, scripts: 'stale copy', ts: source.scripts } } });
  const targetForms = [{ ...forms[0], widget: { draft: false, deleted: false, version: 8 } }, { ...forms[1], widget: { draft: false, deleted: false, version: 3 } }];
  const elma = fakeElma({ widgets: { [`${NS}/form_1`]: { version: 8, descriptor: descriptor('director, by kind') }, [`${NS}/form_2`]: { version: 3, descriptor: descriptor('fix') } },
    templates: { [`${NS}/contract_processing`]: { version: 24, process: { items: {} }, context: {}, scripts: '', settings: {}, manualRun: false, hideInList: false, forms: targetForms } } });
  const session = await signedIn(elma);
  const template = sourceTemplate(dir, objectName(`${NS}/contract_processing`));
  // The director's form still differs on the target: the process is not written.
  const early = await publishTemplate(session, template, { comment: 'W-477', forms: templateForms(dir, template) });
  assert.match(early.reason, /form contract_management\.contracts\/form_1 on the target differs from the source's: publish the form first; nothing was written/);
  assert.equal(elma.state.templates[`${NS}/contract_processing`].version, 24);
  assert.equal((await publishWidget(session, sourceWidget(dir, objectName(`${NS}/form_1`)), { comment: 'W-477' })).version, 9);
  const result = await publishTemplate(session, template, { comment: 'W-477', forms: templateForms(dir, template) });
  assert.deepEqual({ status: result.status, before: result.before, version: result.version, readback: result.readback, pins: result.pins },
    { status: 'published', before: 24, version: 25, readback: 'match', pins: { form_1: 9, form_2: 3 } }, 'DEV2 pinned 11 and 2; the target holds 9 and 3');
  const stored = elma.state.templates[`${NS}/contract_processing`];
  assert.equal(stored.scripts, source.scripts);
  assert.deepEqual(stored.forms.map((form) => form.widget.version), [9, 3]);
  const puts = elma.requests.filter((request) => request.method === 'PUT' && /templates\/t-[^/]+$/.test(request.path));
  assert.deepEqual(puts.map((put) => [put.body.draft, Boolean(put.lockHash)]), [[true, true], [false, true]], 'a draft first, then its publication, under the lock');
  assert.ok(puts[1].body.comment === 'W-477' && puts[1].body.protocol.version === 1);
  assert.equal(elma.state.published[`${stored.__id}/25`].runtime, source.scripts, 'the target built the published code from the draft');
  assert.equal(Object.keys(elma.state.locks).length, 0);
  // An import can leave a process whose source equals the export's running old code: equal source is no proof, so it is built again.
  stored.runtime = 'stale';
  const again = await publishTemplate(session, template, { comment: 'W-477', forms: templateForms(dir, template) });
  assert.deepEqual({ status: again.status, version: again.version, readback: again.readback }, { status: 'published', version: 27, readback: 'match' }, 'an unchanged script goes out marked first, then as it is');
  assert.equal(elma.state.published[`${stored.__id}/26`].scripts, `${source.scripts}\n// build`);
  assert.equal(elma.state.published[`${stored.__id}/27`].scripts, source.scripts);
  assert.equal(elma.state.published[`${stored.__id}/27`].runtime, source.scripts);
  // A publication the target never shows ends the call before the next draft, and is never answered «published».
  elma.state.mutate = (kind, key, item) => { if (kind === 'process' && item.version === 28) item.version = 27; };
  const lost = await publishTemplate(session, template, { comment: 'W-477', forms: templateForms(dir, template), draftWait: { tries: 1, ms: 0 } });
  assert.equal(lost.status, 'failed');
  assert.match(lost.reason, /did not show the published version in time/);
  // A retry finds the marked text there, a changed one, so a single publication restores the source.
  elma.state.mutate = null;
  assert.equal((await publishTemplate(session, template, { comment: 'W-477', forms: templateForms(dir, template) })).version, 28);
  assert.equal(stored.scripts, source.scripts);
  // The second publication is lost: the marked version stays published, and the answer and the note name it.
  elma.state.mutate = (kind, key, item) => { if (kind === 'process' && item.version === 30) item.version = 29; };
  const note = {};
  const half = await publishTemplate(session, template, { comment: 'W-477', forms: templateForms(dir, template), note, draftWait: { tries: 1, ms: 0 } });
  assert.deepEqual({ status: half.status, version: half.version, build: note.build }, { status: 'failed', version: 29, build: 29 });
  assert.match(half.reason, /only its build version 29 was published/);
});

test('a process whose variable the source deleted is published although the target stamps the deletion', async (t) => {
  const amount = { code: 'amount', type: 'MONEY', deleted: false }, director = { code: 'director', type: 'STRING', deleted: false };
  const source = { process: { items: {} }, context: [amount, { ...director, deleted: true }], scripts: 'async function next() {}', settings: {}, manualRun: false, hideInList: false, forms: [] };
  const dir = exportFolder(t, { templates: { [`${NS}/training`]: { ...source, ts: source.scripts } } });
  const elma = fakeElma({ templates: { [`${NS}/training`]: { ...source, version: 9, context: [amount, director], scripts: 'async function next() { director(); }' } } });
  const session = await signedIn(elma), template = sourceTemplate(dir, objectName(`${NS}/training`));
  const result = await publishTemplate(session, template, { comment: 'W-553', forms: {}, draftWait: { tries: 1, ms: 0 } });
  assert.deepEqual({ status: result.status, version: result.version, readback: result.readback }, { status: 'published', version: 10, readback: 'match' }, result.reason);
  const held = elma.state.templates[`${NS}/training`];
  assert.equal(held.context[1].__deletedBy, 'SYNTH-admin', 'the stamp stays on the target');
  // Only the stamps are left out: a variable deleted on one side only still differs, in the export comparison too.
  const path = `processor/entities/${NS}/template/training.json`;
  const hashOf = (context) => semanticHashes(exportFolder(t, { templates: { [`${NS}/training`]: { ...source, context, ts: source.scripts } } }), [path])[path];
  assert.equal(hashOf(held.context), hashOf(source.context));
  assert.notEqual(hashOf([amount, director]), hashOf(source.context));
});

test('a process is not written when the target has none, holds a draft or its check fails', async (t) => {
  const forms = [{ code: 'form_1', widget: { draft: false, deleted: false, version: 5 } }];
  const dir = exportFolder(t, { widgets: { [`${NS}/form_1`]: { descriptor: descriptor('one') } },
    templates: { [`${NS}/new_process`]: { process: {}, forms }, [`${NS}/drafted`]: { process: { a: 1 }, forms }, [`${NS}/checked`]: { process: { b: 2 }, forms } } });
  const held = { version: 3, process: {}, context: {}, scripts: '', settings: {}, forms: [{ code: 'form_1', widget: { version: 1 } }] };
  const elma = fakeElma({ widgets: { [`${NS}/form_1`]: { version: 1, descriptor: descriptor('one') } },
    templates: { [`${NS}/drafted`]: { ...held, draft: true }, [`${NS}/checked`]: held } });
  elma.state.validateErrors = [{ level: 'error', message: 'exit without target' }];
  const session = await signedIn(elma);
  const run = (code) => { const template = sourceTemplate(dir, objectName(`${NS}/${code}`)); return publishTemplate(session, template, { comment: 'W-477', forms: templateForms(dir, template) }); };
  assert.match((await run('new_process')).reason, /no such published process: import it first/);
  assert.match((await run('drafted')).reason, /unpublished draft/);
  const checked = await run('checked');
  assert.match(checked.reason, /check of the scheme failed \(1 error/);
  assert.equal(elma.requests.filter((request) => request.method === 'PUT' && !request.path.endsWith('/validate')).length, 0);
});

test('a Designer publication compares with the source without compiled scripts, version numbers, form pins or history marks', (t) => {
  const make = (version, pin, runtime, history) => {
    const dir = exportFolder(t, { widgets: { [`${NS}/create_form`]: { descriptor: descriptor('new') } }, templates: { [`${NS}/p`]: { process: { a: 1 }, forms: [{ code: 'f', widget: { version: pin } }] } } });
    const entity = join(dir, 'widgets', 'entities', NS, 'create_form');
    writeFileSync(entity, JSON.stringify({ namespace: NS, code: 'create_form', version, runtime: { clientScripts: runtime }, descriptor: descriptor('new') }));
    writeFileSync(join(dir, 'widgets', 'manifest.json'), JSON.stringify({ entities: [{ code: 'create_form', history: [{ version: history }] }] }));
    return semanticHashes(dir, [`widgets/entities/${NS}/create_form`, `processor/entities/${NS}/template/p.json`, 'widgets/manifest.json', 'objects/other.json']);
  };
  const source = make(1, 11, 'dev2 compiled', 'h-dev2'), target = make(9, 9, 'test compiled', 'h-test');
  assert.deepEqual(Object.keys(source).sort(), [`processor/entities/${NS}/template/p.json`, 'widgets/manifest.json', `widgets/entities/${NS}/create_form`].sort());
  assert.deepEqual(source, target);
});
