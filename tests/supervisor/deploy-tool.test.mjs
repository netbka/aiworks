// The deploy tools of a web build run (aiworks#64, deploy-tool.mjs): file tools confined to the run's scratch folder,
// deploy values only on the child that needs them, PROD only with the run's permit, every output cut of values, every
// export and deploy recorded. Fake packer and fake elma-dev; synthetic values; no server is contacted.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDeployTools, finishDeployTool, readbackProof, readDeployEvents } from '../../src/supervisor/deploy-tool.mjs';
import { fakeElma } from './fixtures/fake-elma-designer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const VALUES = { ELMA_TEST_CREDENTIAL_HOST: 'https://test.example.invalid', ELMA_TEST_TOKEN: 'SYNTHtestTOKEN-0001',
  ELMA_TEST_ADMIN_PASSWORD: 'SYNTH"pass\\word-0001', ELMA_PROD_CREDENTIAL_HOST: 'https://prod.example.invalid',
  ELMA_PROD_TOKEN: 'SYNTHprodTOKEN-0002', ELMA_DEV2_CREDENTIAL_HOST: 'https://dev2.example.invalid', ELMA_DEV2_TOKEN: 'SYNTHdev2TOKEN-0003' };
const SECRETS = Object.entries(VALUES).filter(([key]) => !key.endsWith('_CREDENTIAL_HOST')).map(([, value]) => value);
const git = (cwd, ...args) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
};
const lines = (file) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];

/** A run's scratch and state folders, a fake platform worktree (a Git repository with elma-dev) and the logs. */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-deploy-tool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runDir = join(dir, 'run'), worktree = join(dir, 'platform');
  const scratch = join(runDir, 'deploy-scratch'), state = join(runDir, 'deploy-state');
  for (const path of [scratch, state, join(worktree, 'elma-development', 'bin')]) mkdirSync(path, { recursive: true });
  cpSync(join(here, 'fixtures', 'fake-elma-dev.mjs'), join(worktree, 'elma-development', 'bin', 'elma-dev.mjs'));
  writeFileSync(join(worktree, '.gitignore'), '.local/\n**/.solution-token.local.json\n');
  git(worktree, 'init', '-q', '-b', 'task');
  git(worktree, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'add', '-A');
  git(worktree, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'platform');
  const logs = { FAKE_PM_LOG: join(dir, 'pm.jsonl'), FAKE_ELMA_LOG: join(dir, 'elma.jsonl') };
  const config = { scratch, state, runId: 'run-1', home: dir, node: process.execPath, elmaWorktree: worktree,
    elmaTaskId: 'aiworks-deploy', packer: { command: [process.execPath, join(here, 'fixtures', 'fake-packer.mjs')], hostEnv: 'PACKER_HOST', tokenEnv: 'PACKER_TOKEN' } };
  // Only what a child needs to start, never the host's own deploy names: a host with DEPLOY_ALLOW_PROD set must not matter.
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE)$/i.test(key)));
  const tools = (extra = {}, options = {}) => createDeployTools(config, { ...base, ...logs, ...VALUES, ...extra }, options);
  return { dir, runDir, state, worktree, scratch, tools, pm: () => lines(logs.FAKE_PM_LOG), elma: () => lines(logs.FAKE_ELMA_LOG) };
}

test('the file tools reach only the scratch folder: no parent path, absolute path or link out of it', (t) => {
  const { dir, scratch, tools: make } = setup(t);
  const tools = make();
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'outside the scratch folder');
  // A junction needs no rights on Windows; elsewhere it is a directory symlink.
  symlinkSync(outside, join(scratch, 'link'), 'junction');
  const refused = (call) => assert.throws(call, (error) => error.refusal === true);
  for (const path of ['../outside/secret.txt', '..\\outside\\secret.txt', 'a/../../outside/secret.txt', join(outside, 'secret.txt'),
    'C:/Windows/win.ini', '/etc/hosts', '\\\\host\\share\\x', 'link/secret.txt', 'link']) {
    refused(() => tools.read_file({ path }));
    refused(() => tools.write_file({ path, content: 'x' }));
  }
  refused(() => tools.copy({ from: 'link', to: 'copied' }));
  refused(() => tools.copy({ from: 'note.txt', to: 'link/note.txt' }));
  refused(() => tools.list_files({ dir: 'link' }));
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'outside the scratch folder', 'nothing outside was written');
  tools.write_file({ path: 'objects/note.txt', content: 'inside' });
  assert.equal(tools.read_file({ path: 'objects/note.txt' }).text, 'inside');
});

test('a deploy gets only its tier\'s values on the elma-dev child, from a committed clean worktree; outputs are cut and every call recorded', async (t) => {
  const { runDir, state, worktree, scratch, tools: make, pm, elma } = setup(t);
  const tools = make();
  // Read-only exports from the source and the target: each packer child gets only its server's host and token.
  const source = await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  const target = await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  assert.equal(source.exitCode, 0);
  // (Each export is also packed and unpacked once, without any server value, to record its forms: deploy's author check.)
  assert.deepEqual(pm().filter((call) => call.command === 'export').map((call) => call.env), [
    { PACKER_HOST: VALUES.ELMA_DEV2_CREDENTIAL_HOST, PACKER_TOKEN: VALUES.ELMA_DEV2_TOKEN },
    { PACKER_HOST: VALUES.ELMA_TEST_CREDENTIAL_HOST, PACKER_TOKEN: VALUES.ELMA_TEST_TOKEN }]);
  // The package's own solution token is moved out of the scratch folder.
  const solutionToken = `SOLUTIONtoken-${VALUES.ELMA_TEST_CREDENTIAL_HOST.length}-synthetic`;
  assert.doesNotMatch(readFileSync(join(scratch, 'target', 'package.json'), 'utf8'), new RegExp(solutionToken));
  tools.copy({ from: 'source/objects/form.json', to: 'target/objects/form.json' });
  const packed = await tools.pack({ dir: 'target', archive: 'target.e365' });
  assert.match(packed.sha256, /^[a-f0-9]{64}$/);
  assert.match(readFileSync(join(state, 'archives', 'target.e365'), 'utf8'), new RegExp(solutionToken), 'the archive, outside the scratch folder, carries the real token');

  const deployed = await tools.deploy({ server: 'test', archive: 'target.e365' });
  assert.equal(deployed.exitCode, 0);
  assert.equal(deployed.archiveSha256, packed.sha256);
  const [call] = elma();
  assert.deepEqual(call.argv, ['deploy', 'test', 'sample_solution']);
  assert.deepEqual(call.env, { ELMA_TASK_ID: 'aiworks-deploy', ELMA_TEST_HOST: VALUES.ELMA_TEST_CREDENTIAL_HOST, DEPLOY_ALLOW_PROD: 'false',
    ELMA_TEST_CREDENTIAL_HOST: VALUES.ELMA_TEST_CREDENTIAL_HOST, ELMA_TEST_TOKEN: VALUES.ELMA_TEST_TOKEN, ELMA_TEST_ADMIN_PASSWORD: VALUES.ELMA_TEST_ADMIN_PASSWORD },
  'no PROD or DEV2 value, no permit');
  // elma-dev deploys a committed, clean tree; the solution token stays in its gitignored sidecar.
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.equal(deployed.commit, git(worktree, 'rev-parse', 'HEAD'));
  assert.doesNotMatch(git(worktree, 'show', 'HEAD:elma-development/elma/solutions/sample_solution/package.json'), new RegExp(solutionToken));
  assert.equal(JSON.parse(git(worktree, 'show', 'HEAD:elma-development/elma/solutions/sample_solution/objects/form.json')).from, VALUES.ELMA_DEV2_CREDENTIAL_HOST);

  const results = JSON.stringify([source, target, packed, deployed, tools.read_file({ path: 'target/package.json' })]);
  for (const value of [...SECRETS, solutionToken]) assert.ok(!results.includes(value), 'no value in a tool result');
  assert.match(deployed.output, /with \[credential\]/);

  const events = readDeployEvents(runDir);
  assert.deepEqual(events.map(({ tool, server, code, exitCode }) => `${tool}:${server}:${code}:${exitCode}`),
    ['export_solution:dev2:sample_solution:0', 'export_solution:test:sample_solution:0', 'deploy:test:sample_solution:0']);
  assert.equal(events[2].archiveSha256, packed.sha256);
  assert.equal(events[2].commit, deployed.commit);
  for (const value of [...SECRETS, solutionToken]) assert.ok(!JSON.stringify(events).includes(value), 'no value in an event');
  finishDeployTool(runDir);
  assert.deepEqual(readDeployEvents(runDir), [], 'journaled once');
  assert.ok(!existsSync(join(state, 'archives')) && !existsSync(join(state, 'solution-tokens.json')), 'nothing holding the token is left');
});

test('PROD is deployed only when the run holds DEPLOY_ALLOW_PROD=true, and then the child gets it with PROD values only', async (t) => {
  const { tools: make, elma } = setup(t);
  const plain = make();
  plain.write_file({ path: 'pkg/package.json', content: JSON.stringify({ solution: { code: 'sample_solution' } }) });
  await plain.pack({ dir: 'pkg', archive: 'pkg.e365' });
  await assert.rejects(plain.deploy({ server: 'prod', archive: 'pkg.e365' }), (error) => error.refusal === true);
  await assert.rejects(make({ DEPLOY_ALLOW_PROD: 'yes' }).deploy({ server: 'prod', archive: 'pkg.e365' }), (error) => error.refusal === true);
  assert.deepEqual(elma(), [], 'refused before any child');

  const result = await make({ DEPLOY_ALLOW_PROD: 'true' }).deploy({ server: 'prod', archive: 'pkg.e365' });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(elma()[0].env, { ELMA_TASK_ID: 'aiworks-deploy', ELMA_PROD_HOST: VALUES.ELMA_PROD_CREDENTIAL_HOST, DEPLOY_ALLOW_PROD: 'true',
    ELMA_PROD_CREDENTIAL_HOST: VALUES.ELMA_PROD_CREDENTIAL_HOST, ELMA_PROD_TOKEN: VALUES.ELMA_PROD_TOKEN });
  // A TEST deploy from the same run never carries the permit.
  await make({ DEPLOY_ALLOW_PROD: 'true' }).deploy({ server: 'test', archive: 'pkg.e365' });
  assert.equal(elma()[1].env.DEPLOY_ALLOW_PROD, 'false');
});

test('a failed export leaves no readable solution token, and a call stopped mid-run is recorded as interrupted', async (t) => {
  const { runDir, state, tools: make } = setup(t);
  const tools = make({ FAKE_PM_FAIL: '1' });
  const result = await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'broken' });
  assert.equal(result.exitCode, 1);
  const solutionToken = `SOLUTIONtoken-${VALUES.ELMA_TEST_CREDENTIAL_HOST.length}-synthetic`;
  assert.doesNotMatch(tools.read_file({ path: 'broken/package.json' }).text, new RegExp(solutionToken));
  // The start record of a deploy whose run was stopped before its child returned.
  writeFileSync(join(state, 'events.jsonl'), `${readFileSync(join(state, 'events.jsonl'), 'utf8')}${JSON.stringify({ id: 'a1b2c3d4e5f60718',
    phase: 'start', tool: 'deploy', server: 'prod', origin: VALUES.ELMA_PROD_CREDENTIAL_HOST, code: 'sample_solution' })}\n`);
  const events = readDeployEvents(runDir);
  assert.deepEqual(events.map(({ tool, exitCode, interrupted }) => `${tool}:${exitCode}:${interrupted ?? false}`),
    ['export_solution:1:false', 'deploy:null:true']);
  // An export's pack round trip stopped mid-run leaves its archive and folder, which hold the real token: cleanup takes them.
  writeFileSync(join(state, 'roundtrip-0a1b2c3d4e5f.e365'), solutionToken);
  mkdirSync(join(state, 'roundtrip-0a1b2c3d4e5f', 'back'), { recursive: true });
  writeFileSync(join(state, 'roundtrip-0a1b2c3d4e5f', 'back', 'package.json'), JSON.stringify({ solution: { token: solutionToken } }));
  finishDeployTool(runDir);
  assert.ok(!existsSync(join(state, 'roundtrip-0a1b2c3d4e5f.e365')) && !existsSync(join(state, 'roundtrip-0a1b2c3d4e5f')), 'no round trip left with the token');
});

test('a Solution its target holds as author (settings.locked: false) deploys no changed form or widget: it is named and refused', async (t) => {
  const { runDir, worktree, tools: make, elma } = setup(t);
  const tools = make({ FAKE_PM_AUTHOR: '1' });
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  // A non-form object still goes by import.
  tools.copy({ from: 'source/objects/form.json', to: 'target/objects/form.json' });
  await tools.pack({ dir: 'target', archive: 'objects.e365' });
  assert.equal((await tools.deploy({ server: 'test', archive: 'objects.e365' })).exitCode, 0);
  const head = git(worktree, 'rev-parse', 'HEAD');
  // A changed form is refused by name, before elma-dev runs and before the platform worktree changes; the call is recorded.
  tools.copy({ from: 'source/widgets/entities/app/creation_form.client.ts', to: 'target/widgets/entities/app/creation_form.client.ts' });
  await tools.pack({ dir: 'target', archive: 'form.e365' });
  await assert.rejects(tools.deploy({ server: 'test', archive: 'form.e365' }), /settings\.locked: false[\s\S]*Designer[\s\S]*export test again[\s\S]*widgets\/entities\/app\/creation_form\.client\.ts/);
  assert.equal(elma().length, 1, 'only the first deploy reached elma-dev');
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), head, 'no commit for the refused deploy');
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.equal(readDeployEvents(runDir).at(-1).refused, true);
  // After a refusal (the form is then changed in the Designer) the old record no longer passes: a fresh export is asked for.
  await tools.pack({ dir: 'target', archive: 'objects2.e365' });
  await assert.rejects(tools.deploy({ server: 'test', archive: 'objects2.e365' }), /export it from test with export_solution first/);
  // Without this run's export of the target, an archive that says locked: false is held to the same rule.
  const fresh = setup(t).tools({ FAKE_PM_AUTHOR: '1' });
  await fresh.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await fresh.pack({ dir: 'source', archive: 'source.e365' });
  await assert.rejects(fresh.deploy({ server: 'test', archive: 'source.e365' }), /export it from test with export_solution first/);
});

test('the target decides, not the archive: an archive from the author source deploys its forms to a target that installed the Solution', async (t) => {
  const { tools: make, elma } = setup(t);
  // DEV2 is the author (locked: false), TEST installed the Solution (locked: true).
  const tools = make({ FAKE_PM_AUTHOR: VALUES.ELMA_DEV2_CREDENTIAL_HOST });
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  await tools.pack({ dir: 'source', archive: 'source.e365' });
  assert.equal((await tools.deploy({ server: 'test', archive: 'source.e365' })).exitCode, 0, 'TEST is not the author: the form goes by import');
  assert.equal(elma().length, 1);
});

test('a concurrent scratch write cannot add files to the server snapshot used for transfer verification', async (t) => {
  const { tools: make } = setup(t);
  const tools = make();
  const pending = tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  tools.write_file({ path: 'source/objects/extra.json', content: 'worker edit' });
  await assert.rejects(pending, (error) => error.refusal === true);
  assert.equal(tools.read_file({ path: 'source/objects/extra.json' }).text, 'worker edit');
  const result = await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths: ['objects/extra.json'] });
  assert.deepEqual(result.unknownPaths, ['objects/extra.json']);
});

test('a transfer is proved only by a fresh export of TEST that matches the source after the last deploy, never on PROD', async (t) => {
  const { dir, runDir, tools: make } = setup(t);
  const state = join(dir, 'servers.json');
  const servers = { [VALUES.ELMA_DEV2_CREDENTIAL_HOST]: { 'objects/form.json': 'new', 'objects/other.json': 'newer on the source, not in this transfer' },
    [VALUES.ELMA_TEST_CREDENTIAL_HOST]: { 'objects/form.json': 'old', 'objects/other.json': 'as it was' } };
  const hold = (host, files) => { Object.assign(servers[host], files); writeFileSync(state, JSON.stringify(servers)); };
  hold(VALUES.ELMA_TEST_CREDENTIAL_HOST, {});
  const tools = make({ FAKE_PM_STATE: state });
  const verify = (paths = ['objects/form.json']) => tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths });
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  assert.deepEqual(tools.compare({ a: 'source', b: 'target' }).changed.files, ['objects/form.json', 'objects/other.json']);
  tools.copy({ from: 'source/objects/form.json', to: 'target/objects/form.json' });
  await tools.pack({ dir: 'target', archive: 'target.e365' });
  const deployed = await tools.deploy({ server: 'test', archive: 'target.e365' });
  assert.deepEqual(deployed.changedOnServer.files, ['objects/form.json']);

  // The command said OK, but the server still holds the old form: no proof.
  const lost = await verify();
  assert.equal(lost.matches, false);
  assert.deepEqual(lost.notAsDeployed.files, ['objects/form.json']);
  assert.equal(readbackProof(readDeployEvents(runDir)), null);
  hold(VALUES.ELMA_TEST_CREDENTIAL_HOST, { 'objects/form.json': 'new' });
  // What the packet asked for and the import left out is named, and so is a path neither server has.
  assert.deepEqual((await verify(['objects/other.json'])).differsFromSource.files, ['objects/other.json']);
  assert.deepEqual((await verify(['objects/form.json', 'objects/typo.json'])).unknownPaths, ['objects/typo.json']);
  assert.equal(readbackProof(readDeployEvents(runDir)), null);

  const match = await verify();
  assert.equal(match.matches, true);
  assert.deepEqual(match.otherDifferences.files, ['objects/other.json'], 'a difference outside the transfer is still named');
  const events = readDeployEvents(runDir);
  assert.deepEqual(readbackProof(events).map(({ code, files }) => ({ code, files })), [{ code: 'sample_solution', files: 1 }]);
  // A deploy after the comparison, a Solution without one, a call cut short or any write to PROD takes the proof away.
  const deploy = events.find((item) => item.tool === 'deploy'), last = events.at(-1);
  for (const more of [deploy, { ...deploy, code: 'second_solution' }, { ...deploy, code: 'second_solution', refused: true }, { ...deploy, code: null, refused: true },
    { ...last, interrupted: true }, { ...last, server: 'prod' }]) assert.equal(readbackProof([...events, more]), null);
  assert.equal(readbackProof([last]), null, 'a comparison without an import proves no transfer');
  for (const attempt of [{ ...deploy, exitCode: 1 }, { ...deploy, exitCode: null }, { ...deploy, refused: true }]) {
    assert.equal(readbackProof([...events, attempt, last]), null, 'a match cannot reuse a previous import success');
    assert.deepEqual(readbackProof([attempt, deploy, last]), readbackProof(events), 'a later successful import can be checked');
  }
});

test('a comparison is no match when the first deploy was not measured, an object is gone or a new manifest is missing', async (t) => {
  const { dir, tools: make, scratch } = setup(t);
  const state = join(dir, 'servers.json');
  const start = { [VALUES.ELMA_DEV2_CREDENTIAL_HOST]: { 'objects/form.json': 'new', 'objects/kept.json': 'kept', 'fresh/manifest.json': '[]', 'fresh/item.json': 'item' },
    [VALUES.ELMA_TEST_CREDENTIAL_HOST]: { 'objects/form.json': 'old', 'objects/kept.json': 'kept' } };
  const hold = (files) => writeFileSync(state, JSON.stringify({ ...start, [VALUES.ELMA_TEST_CREDENTIAL_HOST]: files }));
  const tools = make({ FAKE_PM_STATE: state });
  const verify = (code, paths) => tools.verify_transfer({ server: 'test', source: 'dev2', code, paths });
  const send = async (dirName) => { await tools.pack({ dir: dirName, archive: `${dirName}.e365` }); await tools.deploy({ server: 'test', archive: `${dirName}.e365` }); };
  hold(start[VALUES.ELMA_TEST_CREDENTIAL_HOST]);
  for (const code of ['first', 'second', 'third']) await tools.export_solution({ server: 'dev2', code, dir: `source_${code}` });

  // "first": deployed before TEST was ever exported; a later export and deploy do not make it measured.
  await send('source_first');
  hold(start[VALUES.ELMA_DEV2_CREDENTIAL_HOST]);
  await tools.export_solution({ server: 'test', code: 'first', dir: 'late' });
  await send('late');
  const late = await verify('first', ['objects/form.json']);
  assert.equal(late.matches, false);
  assert.match(late.reason, /not exported before/);

  // "second": the archive lacks an object TEST held, and the import removed it.
  hold(start[VALUES.ELMA_TEST_CREDENTIAL_HOST]);
  await tools.export_solution({ server: 'test', code: 'second', dir: 'target' });
  tools.copy({ from: 'source_second/objects/form.json', to: 'target/objects/form.json' });
  rmSync(join(scratch, 'target', 'objects', 'kept.json'));
  await send('target');
  hold({ 'objects/form.json': 'new' });
  assert.deepEqual((await verify('second', ['objects/form.json'])).differsFromSource.files, ['objects/kept.json']);

  // "third": a new folder went without its manifest, which the platform needs to show the object.
  hold(start[VALUES.ELMA_TEST_CREDENTIAL_HOST]);
  await tools.export_solution({ server: 'test', code: 'third', dir: 'partial' });
  tools.copy({ from: 'source_third/fresh/item.json', to: 'partial/fresh/item.json' });
  await send('partial');
  hold({ ...start[VALUES.ELMA_TEST_CREDENTIAL_HOST], 'fresh/item.json': 'item' });
  assert.deepEqual((await verify('third', ['fresh'])).differsFromSource.files, ['fresh/manifest.json']);

  // Two files that differ only in their line ends differ, and nothing names this host's folders.
  tools.write_file({ path: 'lf.txt', content: 'a\nb\n' });
  tools.write_file({ path: 'crlf.txt', content: 'a\r\nb\r\n' });
  const ends = tools.compare({ a: 'lf.txt', b: 'crlf.txt' });
  assert.equal(ends.same, false);
  assert.ok(!JSON.stringify(ends).includes('deploy-scratch'));
});

// Wiki package 164 (22.12.2026): TEST holds the contracts Solution as its author. Its forms and processes go by
// designer_publish from this run's DEV2 export, and verify_transfer then proves them as the Designer leaves them.
const NS = 'app.items';
const widgetFiles = (label, { version = 1, runtime = 'compiled', history = 'h-1' } = {}) => ({
  [`widgets/entities/${NS}/create_form`]: JSON.stringify({ namespace: NS, code: 'create_form', __name: 'Создание', version, hidden: false, runtime: { clientScripts: runtime },
    descriptor: { template: { values: { label } }, clientScripts: 'copy', serverScripts: 'copy' } }),
  [`widgets/entities/${NS}/create_form.client.ts`]: `// ${label}\n`, [`widgets/entities/${NS}/create_form.server.ts`]: '/* Server scripts module */\n',
  'widgets/manifest.json': JSON.stringify({ entities: [{ code: 'create_form', namespace: NS, history: [{ version: history }] }] }) });
const templateFile = (scripts, pin) => ({ [`processor/entities/${NS}/template/handling.json`]: JSON.stringify({ namespace: NS, code: 'handling', process: { items: {} }, context: {},
  scripts, settings: {}, manualRun: false, hideInList: false, forms: [{ code: 'create_form', widget: { draft: false, deleted: false, version: pin } }] }),
  [`processor/entities/${NS}/template/handling.ts`]: scripts });
const authorPackage = { 'package.json': JSON.stringify({ code: 'sample_solution', solution: { code: 'sample_solution', settings: { isAuthor: true, locked: false } } }) };

function designerRig(t) {
  const rig = setup(t);
  const stateFile = join(rig.dir, 'servers.json');
  const hold = (test, dev2 = { ...widgetFiles('new'), ...templateFile('run()', 11) }) => writeFileSync(stateFile, JSON.stringify({ [VALUES.ELMA_DEV2_CREDENTIAL_HOST]: dev2,
    [VALUES.ELMA_TEST_CREDENTIAL_HOST]: { ...authorPackage, ...test } }));
  hold({ ...widgetFiles('old', { version: 1, history: 'h-test' }), ...templateFile('old()', 8) });
  const elma = fakeElma({ email: 'admin@test.example.invalid', password: VALUES.ELMA_TEST_ADMIN_PASSWORD,
    widgets: { [`${NS}/create_form`]: { version: 8, descriptor: { template: { values: { label: 'old' } }, clientScripts: '// old\n', serverScripts: '/* Server scripts module */\n' } } },
    templates: { [`${NS}/handling`]: { version: 24, process: { items: {} }, context: {}, scripts: 'old()', settings: {}, manualRun: false, hideInList: false,
      forms: [{ code: 'create_form', widget: { draft: false, deleted: false, version: 8 } }] } } });
  const tools = rig.tools({ FAKE_PM_STATE: stateFile, ELMA_TEST_ADMIN_EMAIL: 'admin@test.example.invalid' }, { fetchImpl: elma.fetch });
  const unsigned = rig.tools({ FAKE_PM_STATE: stateFile }, { fetchImpl: elma.fetch });
  return { ...rig, tools, unsigned, elma, hold };
}
const publishArgs = { server: 'test', source: 'dev2', code: 'sample_solution', dir: 'source', widgets: [`${NS}/create_form`], processes: [`${NS}/handling`], comment: 'W-477 TEST' };

// W-457 (24.12.2026): the export has an empty `.server.ts`, the Designer stores no `serverScripts` — a form without a
// server script. It was read back as another form, and the process that uses it was refused.
test('designer_publish takes an empty script file and a script the server does not store for the same form', async (t) => {
  const { tools, elma, hold } = designerRig(t);
  const files = { ...widgetFiles('new'), [`widgets/entities/${NS}/create_form.server.ts`]: '' };
  const entity = JSON.parse(files[`widgets/entities/${NS}/create_form`]); delete entity.descriptor.serverScripts; files[`widgets/entities/${NS}/create_form`] = JSON.stringify(entity);
  hold({ ...files, ...templateFile('old()', 8) }, { ...files, ...templateFile('run()', 11) });
  elma.state.mutate = (kind, _name, item) => { if (kind === 'widget' && !item.descriptor.serverScripts) delete item.descriptor.serverScripts; };
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  const result = await tools.designer_publish(publishArgs);
  assert.equal(result.readback, 'match', JSON.stringify(result));
  assert.deepEqual(result.results.map((item) => item.status), ['published', 'published']);
  // Again: the form is recognised as unchanged; one that gained a server script is not.
  assert.equal((await tools.designer_publish({ ...publishArgs, processes: [] })).results[0].status, 'same');
  elma.state.widgets[`${NS}/create_form`].descriptor.serverScripts = 'async function other() {}';
  const refused = await tools.designer_publish({ ...publishArgs, widgets: [] });
  assert.match(JSON.stringify(refused), /differs from the source's/);
});

test('designer_publish writes forms and processes of the source export on an author target; verify_transfer proves them as the Designer leaves them', async (t) => {
  const { runDir, tools, elma, hold } = designerRig(t);
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  const result = await tools.designer_publish(publishArgs);
  assert.equal(result.readback, 'match', JSON.stringify(result));
  assert.deepEqual(result.results.map((item) => [item.object, item.status, item.version]), [[`${NS}/create_form`, 'published', 9], [`${NS}/handling`, 'published', 25]]);
  assert.deepEqual(elma.state.templates[`${NS}/handling`].forms.map((form) => form.widget.version), [9], 'DEV2 pinned 11; TEST holds 9');
  assert.equal(elma.state.widgets[`${NS}/create_form`].descriptor.clientScripts, '// new\n', 'the .ts file is the script');
  assert.ok(!JSON.stringify(result).includes(VALUES.ELMA_TEST_ADMIN_PASSWORD));
  // TEST's export now: the same form with its own compiled scripts, number and history, the process with its own pin.
  hold({ ...widgetFiles('new', { version: 1, runtime: 'test compiled', history: 'h-test-2' }), ...templateFile('run()', 9) });
  const paths = [`widgets/entities/${NS}/create_form`, `widgets/entities/${NS}/create_form.client.ts`, `processor/entities/${NS}/template/handling.json`];
  const verified = await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths });
  assert.equal(verified.matches, true, JSON.stringify(verified));
  const events = readDeployEvents(runDir);
  assert.deepEqual(events.filter((item) => item.tool === 'designer_publish').map((item) => [item.readback, item.published, item.same, item.failed]), [['match', 2, 0, 0]]);
  assert.deepEqual(readbackProof(events).map((item) => item.code), ['sample_solution']);
  // A process whose scripts did not land is no match.
  hold({ ...widgetFiles('new', { runtime: 'test compiled', history: 'h-test-2' }), ...templateFile('old()', 9) });
  const differs = await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths });
  assert.equal(differs.matches, false);
  assert.deepEqual(differs.differsFromSource.files, [`processor/entities/${NS}/template/handling.ts`]);
  // A process that kept the source's form version is no match either: the target's Designer publishes the form as 9.
  elma.state.published[`${elma.state.templates[`${NS}/handling`].__id}/${elma.state.templates[`${NS}/handling`].version}`].forms[0].widget.version = 11;
  hold({ ...widgetFiles('new', { runtime: 'test compiled', history: 'h-test-2' }), ...templateFile('run()', 11) });
  const pinned = await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths });
  assert.equal(pinned.matches, false, JSON.stringify(pinned));
  assert.match(pinned.formVersions.problems[0], /handling: form create_form pinned at 11, the target publishes 9/);
  assert.equal(readbackProof(readDeployEvents(runDir)), null);
});

test('designer_publish takes only an unedited export of the source, the target\'s administrator sign-in, and PROD only with the permit', async (t) => {
  const { tools, unsigned, elma } = designerRig(t);
  await assert.rejects(tools.designer_publish(publishArgs), /Export sample_solution from dev2 into source with export_solution first/);
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await assert.rejects(tools.designer_publish({ ...publishArgs, widgets: ['create_form'] }), /namespace\/code/);
  await assert.rejects(tools.designer_publish({ ...publishArgs, widgets: [`${NS}/view_form`] }), /not a widget of the dev2 export/);
  await assert.rejects(tools.designer_publish({ ...publishArgs, server: 'prod' }), /PROD is not allowed in this run/);
  await assert.rejects(tools.designer_publish({ ...publishArgs, source: 'test' }), /source is another server/);
  await assert.rejects(tools.designer_publish(publishArgs), /Export sample_solution from test with export_solution before the first designer_publish/);
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  await assert.rejects(unsigned.designer_publish(publishArgs), /no TEST administrator sign-in \(ELMA_TEST_ADMIN_EMAIL and ELMA_TEST_ADMIN_PASSWORD\)/);
  tools.write_file({ path: `source/widgets/entities/${NS}/create_form.client.ts`, content: '// typed by the worker\n' });
  await assert.rejects(tools.designer_publish(publishArgs), /changed after export_solution wrote it/);
  assert.equal(elma.requests.length, 0, 'no call reached the server');
});

test('verify_transfer compares each form of a checked process with the source, and a process the Designer cannot find is no match', async (t) => {
  const { tools, elma, hold } = designerRig(t);
  // TEST's Designer already publishes the source's form (version 8), but TEST's export says otherwise; it never changes in
  // the run, so only the process brings it into the comparison.
  elma.state.widgets[`${NS}/create_form`].descriptor = { template: { values: { label: 'new' } }, clientScripts: '// new\n', serverScripts: '/* Server scripts module */\n' };
  hold({ ...widgetFiles('stale', { version: 1, history: 'h-test' }), ...templateFile('old()', 8) });
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  const result = await tools.designer_publish({ ...publishArgs, widgets: [] });
  assert.equal(result.readback, 'match', JSON.stringify(result));
  hold({ ...widgetFiles('stale', { version: 1, history: 'h-test' }), ...templateFile('run()', 8) });
  const paths = [`processor/entities/${NS}/template/handling.json`];
  const coincident = await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths });
  assert.equal(coincident.matches, false, 'the pin is right by number, the form is not the source\'s');
  assert.ok(coincident.differsFromSource.files.includes(`widgets/entities/${NS}/create_form`), JSON.stringify(coincident));
  // The form as the source has it (the history mark stays: nobody published it in this run).
  hold({ ...widgetFiles('new', { version: 1, runtime: 'test compiled', history: 'h-test' }), ...templateFile('run()', 8) });
  const fixed = await tools.verify_transfer({ server: "test", source: "dev2", code: "sample_solution", paths });
  assert.equal(fixed.matches, true, JSON.stringify(fixed));
  delete elma.state.templates[`${NS}/handling`];
  const missing = await tools.verify_transfer({ server: 'test', source: 'dev2', code: 'sample_solution', paths });
  assert.equal(missing.matches, false);
  assert.match(missing.formVersions.problems[0], /handling: in the export, but the target's Designer publishes no version of it/);
});

test('designer_publish refuses a target that only installed the Solution', async (t) => {
  const { tools, elma, hold } = designerRig(t);
  hold({ 'package.json': JSON.stringify({ code: 'sample_solution', solution: { code: 'sample_solution', settings: { isAuthor: false, locked: true } } }), ...widgetFiles('old', { version: 1 }) });
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  await assert.rejects(tools.designer_publish(publishArgs), /TEST does not hold sample_solution as its author \(settings\.locked is true/);
  assert.equal(elma.requests.length, 0);
});

test('an author target takes no changed process by deploy: it is named for designer_publish', async (t) => {
  const { tools, elma } = designerRig(t);
  await tools.export_solution({ server: 'dev2', code: 'sample_solution', dir: 'source' });
  await tools.export_solution({ server: 'test', code: 'sample_solution', dir: 'target' });
  tools.copy({ from: `source/processor/entities/${NS}/template/handling.json`, to: `target/processor/entities/${NS}/template/handling.json` });
  await tools.pack({ dir: 'target', archive: 'process.e365' });
  await assert.rejects(tools.deploy({ server: 'test', archive: 'process.e365' }),
    /settings\.locked: false[\s\S]*designer_publish[\s\S]*processor\/entities\/app\.items\/template\/handling\.json/);
  assert.equal(elma.requests.length, 0);
});
