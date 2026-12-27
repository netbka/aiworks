// Document templates in designer_publish (Wiki W-553): replaced from the source export with the process that fills them,
// never over a change made by hand on the target, and put back when one of them fails.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDeployTools } from '../../src/supervisor/deploy-tool.mjs';
import { fakeElma } from './fixtures/fake-elma-designer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const NS = 'app.items', A = '00000000-0000-4000-8000-00000000000a', B = '00000000-0000-4000-8000-00000000000b';
const text = (code) => ({ code, type: 'STRING', array: false });
const paper = (code, name, body, variables, history) => ({ code, name, body, variables, history });
const files = (...papers) => ({
  'package.json': JSON.stringify({ code: 'sample_solution', solution: { code: 'sample_solution', settings: { locked: false } } }),
  'templates/manifest.json': JSON.stringify({ entities: papers.map((item) => ({ code: item.code, history: item.history.map((version) => ({ version })) })) }),
  ...Object.fromEntries(papers.flatMap((item) => [
    [`templates/entities/${NS}/${item.code}`, JSON.stringify({ __name: item.name, code: item.code, namespace: NS, extension: 'docx', variables: item.variables })],
    [`templates/resources/${NS}/${item.code}/${item.name}.docx`, item.body]])) });
const server = (...papers) => Object.fromEntries(papers.map((item) => [item.code, { __id: `id-${item.code.at(-1)}`, code: item.code, __name: item.name, namespace: NS, extension: 'docx', fileName: `${item.name}.docx`, text: item.body, variables: item.variables }]));

const NEW = [paper(A, 'Loan', 'new {$name} {$director}', [text('name'), text('director')], ['v1', 'v2']), paper(B, 'Act', 'new act {$name}', [text('name')], ['v1', 'v2'])];
const OLD = [paper(A, 'Loan', 'old {$name}', [text('name')], ['v1']), paper(B, 'Act', 'old act {$name}', [text('name')], ['v1'])];

function rig(t, target = OLD, source = NEW) {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-doc-templates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scratch = join(dir, 'run', 'deploy-scratch'), state = join(dir, 'run', 'deploy-state'), stateFile = join(dir, 'servers.json');
  mkdirSync(scratch, { recursive: true }); mkdirSync(state, { recursive: true });
  const elma = fakeElma({ email: 'admin@test.example.invalid', documents: server(...target) });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE)$/i.test(key))), FAKE_PM_STATE: stateFile, FAKE_PM_LOG: join(dir, 'pm.jsonl'),
    ELMA_DEV2_CREDENTIAL_HOST: 'https://dev2.example.invalid', ELMA_DEV2_TOKEN: 'SYNTH-dev2-token-01', ELMA_TEST_CREDENTIAL_HOST: 'https://test.example.invalid', ELMA_TEST_TOKEN: 'SYNTH-test-token-01',
    ELMA_TEST_ADMIN_EMAIL: 'admin@test.example.invalid', ELMA_TEST_ADMIN_PASSWORD: elma.password };
  const hold = (test, dev2 = source) => writeFileSync(stateFile, JSON.stringify({ [env.ELMA_DEV2_CREDENTIAL_HOST]: files(...dev2), [env.ELMA_TEST_CREDENTIAL_HOST]: files(...test) }));
  hold(target);
  const tools = createDeployTools({ scratch, state, runId: 'run-1', home: dir, node: process.execPath, elmaWorktree: dir, elmaTaskId: 'aiworks-deploy',
    packer: { command: [process.execPath, join(here, 'fixtures', 'fake-packer.mjs')], hostEnv: 'PACKER_HOST', tokenEnv: 'PACKER_TOKEN' } }, env, { fetchImpl: elma.fetch });
  // A run before this one exported DEV2 when it held the older templates: they are DEV2's own, not a change by hand.
  const earlier = async () => { hold(target, OLD); await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'earlier' }); hold(target); };
  const exports = async ({ seen = true } = {}) => { if (seen) await earlier(); await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' }); await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' }); };
  const publish = (extra = {}) => tools.designer_publish({ server: 'test', source: 'dev2', code: 'sample_solution', dir: 'source', documents: [A, B], comment: 'W-553', ...extra });
  const texts = () => Object.values(elma.state.documents).map((item) => elma.state.files[item.hash]);
  const writes = () => elma.requests.filter((item) => item.method === 'PUT' && /doctemplates\/id-/.test(item.path)).length;
  return { dir, state, tools, elma, hold, exports, publish, texts, writes };
}

test('a template gets the source\'s file and variable types, its old file is kept, and verify_transfer proves it', async (t) => {
  const { state, tools, exports, publish, texts, elma, hold } = rig(t);
  await exports();
  const result = await publish();
  assert.equal(result.readback, 'match', JSON.stringify(result));
  assert.deepEqual(result.results.map((item) => [item.status, item.variables?.added]), [['published', ['director']], ['published', []]]);
  assert.deepEqual(texts(), ['new {$name} {$director}', 'new act {$name}']);
  assert.equal(readFileSync(join(state, 'doc-templates', 'test', `${A}.docx`), 'utf8'), 'old {$name}');
  // TEST numbers its own versions and fills its own defaults into the variables.
  hold(NEW.map((item) => ({ ...item, history: ['v1', 'test-2'], variables: item.variables.map((field) => ({ ...field, data: null })) })));
  const verified = await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths: [`templates/entities/${NS}/${A}`] });
  assert.equal(verified.matches, true, JSON.stringify(verified));
  elma.state.documents[A].variables[0].type = 'FLOAT';
  hold([{ ...NEW[0], variables: [{ ...text('name'), type: 'FLOAT' }, text('director')] }, NEW[1]]);
  assert.equal((await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths: [`templates/entities/${NS}/${A}`] })).matches, false);
});

test('a template changed by hand on the target stops the call before any write; what the last transfer left does not', async (t) => {
  const byHand = [OLD[0], { ...OLD[1], body: 'by hand {$name}', history: ['v1', 'test-hand'] }];
  const { state, exports, publish, texts, writes } = rig(t, byHand);
  await exports();
  const refused = await publish();
  assert.match(JSON.stringify(refused), /Act: the template on the target holds content no recorded transfer or DEV2 export had/);
  assert.equal(writes(), 0);
  assert.deepEqual(texts(), ['old {$name}', 'by hand {$name}']);
  const digest = JSON.parse(readFileSync(join(state, 'exports.json'), 'utf8'))['test:sample_solution'].documents[B].digest;
  const ledger = join(state, 'doc-template-ledger.json'), kept = JSON.parse(readFileSync(ledger, 'utf8'));
  writeFileSync(ledger, JSON.stringify({ ...kept, [`test:${B}`]: digest }));
  assert.equal((await publish()).readback, 'match');
});

test('a change by hand that added no version is refused, and so is DEV2 content put over a recorded transfer', async (t) => {
  const { exports, publish, texts, writes } = rig(t, [OLD[0], { ...OLD[1], body: 'by hand {$name}' }]);
  await exports();
  assert.match(JSON.stringify(await publish()), /Act: the template on the target holds content no recorded/);
  assert.equal(writes(), 0);
  assert.equal((await publish({ settledDocuments: [B] })).readback, 'match');
  assert.deepEqual(texts(), ['new {$name} {$director}', 'new act {$name}']);

  const recorded = rig(t);
  await recorded.exports();
  const ledger = join(recorded.state, 'doc-template-ledger.json');
  writeFileSync(ledger, JSON.stringify({ ...JSON.parse(readFileSync(ledger, 'utf8')), [`test:${B}`]: 'what the last transfer left' }));
  assert.match(JSON.stringify(await recorded.publish()), /Act: the template on the target was changed there/);
  writeFileSync(ledger, '{ torn');
  assert.match(JSON.stringify(await recorded.publish()), /cannot be read/);
  assert.equal(recorded.writes(), 0);
  assert.equal(readFileSync(ledger, 'utf8'), '{ torn');
});

test('without a record of the target\'s content nothing is replaced', async (t) => {
  const { exports, publish, writes } = rig(t);
  await exports({ seen: false });
  assert.match(JSON.stringify(await publish()), /holds content no recorded/);
  assert.equal(writes(), 0);
});

test('when one template is not replaced, the one replaced before it is put back', async (t) => {
  const { exports, publish, texts, elma } = rig(t);
  await exports();
  elma.state.failDocument = B;
  const result = await publish();
  assert.equal(result.readback, 'not proved');
  assert.match(JSON.stringify(result), /put back as it was/);
  assert.deepEqual(result.results.map((item) => item.status), ['failed', 'failed']);
  assert.deepEqual(texts(), ['old {$name}', 'old act {$name}']);
});

test('a variable without a type, an unknown template and a changed target are refused', async (t) => {
  const untyped = rig(t, OLD, [{ ...NEW[0], variables: [text('name')] }, NEW[1]]);
  await untyped.exports();
  assert.match(JSON.stringify(await untyped.publish()), /no type for director/);
  assert.equal(untyped.writes(), 0);
  await assert.rejects(untyped.publish({ documents: ['00000000-0000-4000-8000-0000000000ff'] }), /not a document template of the dev2 export/);
  untyped.elma.state.files[untyped.elma.state.documents[B].hash] = 'later {$name}';
  assert.match(JSON.stringify(await untyped.publish({ documents: [B] })), /export it again/);
});
