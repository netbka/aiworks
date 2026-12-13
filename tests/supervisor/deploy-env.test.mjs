// A web build task's deploy environment (aiworks#64): references by allowlisted name, switched on per project in the
// registry, resolved only into the implementer run's process environment and cut from everything the run leaves.
// Synthetic values and origins only.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertRegisteredTarget, scopeDigest, validateDeclaration } from '../../src/supervisor/campaign.mjs';
import { deployEnvSpec, redactAbandonedRun, resolveDeployEnv } from '../../src/supervisor/deploy-env.mjs';
import { declaration, environment, GOVERNANCE, runUntil, skipWithoutSqlite } from './helpers.mjs';

const DEV = 'https://dev.example.invalid';
const FAKE = { 'sampleapp-test-host': DEV, 'sampleapp-test-token': 'SYNTHETICtokenVALUE-4f1d', 'sampleapp-test-password': 'SYNTHETIC"pass\\word' };
const deployEnv = { ELMA_TEST_CREDENTIAL_HOST: 'sampleapp-test-host', ELMA_TEST_TOKEN: 'sampleapp-test-token', ELMA_TEST_ADMIN_PASSWORD: 'sampleapp-test-password' };
const buildTask = { id: 'W1', issue: 439, title: 'transfer to TEST', deliverable: 'report', goal: 'Import the synthetic package on TEST.',
  dependsOn: [], acceptance: ['A1 the package is imported'], references: ['AGENTS.md'], web: { urls: [`${DEV}/app`], mode: 'build', deployEnv } };
const buildDeclaration = () => {
  const d = declaration({ tasks: [structuredClone(buildTask)] });
  d.executor = { kind: 'claude-cli', model: 'opus', permissionMode: 'auto', implementerTimeoutMinutes: 1, verifierTimeoutMinutes: 1 };
  return d;
};

/** A governance copy whose sampleapp entry has `web`. */
function governanceWith(t, web) {
  const scratch = mkdtempSync(join(tmpdir(), 'aiworks-deploy-gov-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'governance');
  cpSync(GOVERNANCE, root, { recursive: true });
  const entry = join(root, 'registry', 'projects', 'sampleapp.json');
  writeFileSync(entry, JSON.stringify({ ...JSON.parse(readFileSync(entry, 'utf8')), web }, null, 2));
  return root;
}

test('a deploy environment is declared by allowlisted name and reference, in the scope, and refused without the registry switch', (t) => {
  const d = buildDeclaration();
  validateDeclaration(structuredClone(d));
  const invalid = (change) => { const copy = structuredClone(d); change(copy.tasks[0].web); assert.throws(() => validateDeclaration(copy), /deployEnv|allowProd/); };
  invalid((web) => { web.deployEnv.PATH = 'sampleapp-path'; });
  invalid((web) => { web.deployEnv.ELMA_DEV_TOKEN = 'sampleapp-dev-token'; });
  invalid((web) => { web.deployEnv.ELMA_DEV2_SSH_PASS = 'sampleapp-dev2-ssh'; }); // DEV2 is an export source only
  invalid((web) => { web.deployEnv.ELMA_TEST_TOKEN = 'a value with spaces'; });
  invalid((web) => { delete web.deployEnv.ELMA_TEST_CREDENTIAL_HOST; });
  invalid((web) => { delete web.mode; });
  invalid((web) => { web.allowProd = true; });
  const other = structuredClone(d);
  other.tasks[0].web.deployEnv.ELMA_TEST_TOKEN = 'sampleapp-other-token';
  assert.notEqual(scopeDigest(other), scopeDigest(d), 'a changed reference is a changed scope');

  const refused = (root) => assert.throws(() => assertRegisteredTarget(d, root), (error) => error.code === 'WEB_DEPLOY_ENV_NOT_ALLOWED');
  refused(governanceWith(t, { buildOrigins: [DEV] }));
  refused(governanceWith(t, { buildOrigins: [DEV], deployEnv: 'yes' }));
  assert.doesNotThrow(() => assertRegisteredTarget(d, governanceWith(t, { buildOrigins: [DEV], deployEnv: true })));
});

test('a run gets the values only for allowed origins, and DEPLOY_ALLOW_PROD only for a declared, listed, prod-scoped, registry-granted PROD', () => {
  const PROD = 'https://prod.example.invalid';
  const store = (values) => ({ get: (ref) => values[ref] ?? null });
  const web = { urls: [`${DEV}/app`, `${PROD}/app`], mode: 'build', allowProd: true,
    deployEnv: { ELMA_TEST_CREDENTIAL_HOST: 'test-host', ELMA_PROD_CREDENTIAL_HOST: 'prod-host', ELMA_PROD_TOKEN: 'prod-token' } };
  const values = { 'test-host': DEV, 'prod-host': 'prod.example.invalid', 'prod-token': 'SYNTHETICprodTOKEN' };
  const spec = (change = {}) => deployEnvSpec({ web, kind: 'implement', buildOrigins: [DEV, PROD], environment: 'prod', prodGranted: true, sessionId: 's1', ...change });

  const granted = resolveDeployEnv(spec(), store(values));
  assert.equal(granted.env.DEPLOY_ALLOW_PROD, 'true');
  assert.equal(granted.env.ELMA_PROD_TOKEN, values['prod-token']);
  assert.ok(granted.secrets.includes(values['prod-token']));
  assert.equal(resolveDeployEnv(spec({ environment: 'implementation' }), store(values)).env.DEPLOY_ALLOW_PROD, undefined, 'not a prod campaign');
  assert.equal(resolveDeployEnv(spec({ prodGranted: false }), store(values)).env.DEPLOY_ALLOW_PROD, undefined, 'not granted in the registry');
  assert.equal(resolveDeployEnv(deployEnvSpec({ web: { ...web, allowProd: undefined }, kind: 'implement', buildOrigins: [DEV, PROD],
    environment: 'prod', prodGranted: true }), store(values)).env.DEPLOY_ALLOW_PROD, undefined, 'not declared');
  assert.equal(spec({ kind: 'verify' }), null, 'the verifier gets nothing');
  assert.equal(spec({ publicationRepair: true }), null, 'nor does a report-text repair');

  const notAllowed = (s, given) => assert.throws(() => resolveDeployEnv(s, store(given)), (error) => error.code === 'WEB_DEPLOY_ENV_ORIGIN_NOT_ALLOWED' &&
    !Object.values(given).some((value) => error.message.includes(value)));
  notAllowed(spec({ buildOrigins: [DEV] }), values);
  notAllowed(spec(), { ...values, 'test-host': 'https://elsewhere.example.invalid' });
  assert.throws(() => resolveDeployEnv(spec(), store({ ...values, 'prod-token': null })), (error) => error.code === 'WEB_DEPLOY_ENV_UNRESOLVED');
});

test('a run that ended without its runner loses the values from its files and its Claude transcript', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-deploy-abandoned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runDir = join(dir, 'run'), config = join(dir, 'claude-config');
  const transcript = join(config, 'projects', `long-${'x'.repeat(40)}-hashed`);
  mkdirSync(runDir); mkdirSync(transcript, { recursive: true });
  const value = FAKE['sampleapp-test-password'];
  writeFileSync(join(runDir, 'spec.json'), JSON.stringify({ env: { CLAUDE_CONFIG_DIR: config },
    deployEnv: { refs: deployEnv, origins: [DEV], prod: false, credentialStore: { kind: 'windows' }, sessionId: 'session-1' } }));
  writeFileSync(join(runDir, 'stdout.json'), JSON.stringify({ result: `echo ${value}` }));
  writeFileSync(join(transcript, 'session-1.jsonl'), `${JSON.stringify({ content: JSON.stringify({ out: value }) })}
`);
  redactAbandonedRun(runDir, { store: { get: (ref) => FAKE[ref] ?? null } });
  assert.deepEqual(filesWith(dir, [value]), []);
  assert.equal(JSON.parse(readFileSync(join(runDir, 'stdout.json'), 'utf8')).result, 'echo [credential]', 'the result stays valid JSON');
});

/** Every file under `dir` whose bytes contain one of `values`. */
function filesWith(dir, values) {
  const hits = [];
  const walk = (path) => {
    if (statSync(path).isDirectory()) { for (const name of readdirSync(path)) walk(join(path, name)); return; }
    const text = readFileSync(path, 'utf8');
    const forms = (value) => { const once = JSON.stringify(value).slice(1, -1); return [value, once, JSON.stringify(once).slice(1, -1)]; };
    if (values.flatMap(forms).some((form) => text.includes(form))) hits.push(path);
  };
  walk(dir);
  return hits;
}

test('deploy values reach only the implementer process: never its packet, prompt, report, run files, store or verifier', { skip: skipWithoutSqlite }, async (t) => {
  const { Store } = await import('../../src/supervisor/store.mjs');
  const { Controller } = await import('../../src/supervisor/controller.mjs');
  const { campaignStart } = await import('../../src/supervisor/api.mjs');
  const governanceRoot = governanceWith(t, { buildOrigins: [DEV], deployEnv: true });
  const secrets = mkdtempSync(join(tmpdir(), 'aiworks-deploy-store-'));
  t.after(() => rmSync(secrets, { recursive: true, force: true }));
  const envFile = join(secrets, 'deploy.env');
  writeFileSync(envFile, Object.entries(FAKE).map(([ref, value]) => `${ref.toUpperCase().replace(/[^A-Z0-9]/g, '_')}='${value}'`).join('\n'));
  const env = environment({ scenario: { implement: ['report-deploy-env'], verify: ['accept-report-criterion'] },
    config: { governanceRoot, browserLogin: { credentialStore: { kind: 'env-file', path: envFile }, profiles: [] } } });
  const chrome = mkdtempSync(join(tmpdir(), 'aiworks-chrome-'));
  writeFileSync(join(chrome, 'chrome.exe'), '');
  mkdirSync(join(chrome, '155.0.8059.39'));
  // The deploy tool's settings (deploy-tool.mjs); its paths are never used here, as the fake worker calls no tool.
  const config = { ...env.config, commands: { ...env.config.commands, chrome: [join(chrome, 'chrome.exe')] },
    deployTool: { elmaWorktree: join(chrome, 'platform'), elmaTaskId: 'aiworks-deploy', packer: { command: [join(chrome, 'packer.exe')], hostEnv: 'PACKER_HOST', tokenEnv: 'PACKER_TOKEN' } } };
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  const d = buildDeclaration();
  campaignStart(store, d);
  const controller = new Controller({ store, config, dataDir: env.dataDir, fault: null });
  t.after(() => { controller.release(); store.close(); env.cleanup(); rmSync(chrome, { recursive: true, force: true }); });
  await runUntil(controller, store, d.campaignId, (c) => c.control === 'finished');

  const calls = env.calls();
  assert.deepEqual(calls.map((call) => `${call.role}:${call.deployEnv.join(',')}`),
    ['implement:ELMA_TEST_ADMIN_PASSWORD,ELMA_TEST_CREDENTIAL_HOST,ELMA_TEST_TOKEN', 'verify:'], 'only the implementer had them');
  // The deploy tools exist only in the implementer run that has the deploy environment.
  const deployServer = (call) => Object.keys(JSON.parse(call.args[call.args.indexOf('--mcp-config') + 1]).mcpServers).includes('aiworks_deploy')
    && call.args.includes('mcp__aiworks_deploy__deploy');
  assert.deepEqual(calls.map(deployServer), [true, false], 'the verifier gets no deploy tool');
  const secret = [FAKE['sampleapp-test-token'], FAKE['sampleapp-test-password']];
  const ops = store.all('SELECT kind, packet, run_dir FROM operations WHERE campaign_id = ? ORDER BY created_at', d.campaignId);
  for (const op of ops) assert.ok(!secret.some((value) => JSON.stringify(op.packet).includes(value)), `${op.kind} packet`);
  const task = store.task(d.campaignId, 'W1');
  assert.equal(task.state, 'done');
  assert.match(task.result.report, /Deployed with \[credential\]/, 'the echoed values were cut from the report');
  const posted = env.comments().filter((comment) => comment.issue === '439');
  assert.equal(posted.length, 1);
  assert.ok(!secret.some((value) => posted[0].body.includes(value)), 'the published report');
  // Run files (prompt, spec, stdout, stderr, files the worker wrote), the store and journal, the checkouts and gh state.
  assert.deepEqual(filesWith(env.tmp, secret), []);
});

test('a stored build campaign whose registry switch is off is held before dispatch with WEB_DEPLOY_ENV_NOT_ALLOWED', { skip: skipWithoutSqlite }, async (t) => {
  const { Store } = await import('../../src/supervisor/store.mjs');
  const { Controller } = await import('../../src/supervisor/controller.mjs');
  const { campaignStart } = await import('../../src/supervisor/api.mjs');
  const env = environment({ config: { governanceRoot: governanceWith(t, { buildOrigins: [DEV] }) } });
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  const d = buildDeclaration();
  campaignStart(store, d);
  const controller = new Controller({ store, config: env.config, dataDir: env.dataDir, fault: null });
  t.after(() => { controller.release(); store.close(); env.cleanup(); });
  for (let tick = 0; tick < 5; tick++) await controller.tick();
  assert.equal(store.campaign(d.campaignId).blocker.code, 'WEB_DEPLOY_ENV_NOT_ALLOWED');
  assert.equal(store.all('SELECT id FROM operations WHERE campaign_id = ?', d.campaignId).length, 0, 'no run started');
  assert.deepEqual(env.calls(), []);
});

test('a transfer skips the verifier only with the operator\'s switch, the task\'s request and a matching comparison', { skip: skipWithoutSqlite }, async (t) => {
  const prod = { ...deployEnv, ELMA_PROD_CREDENTIAL_HOST: 'prod-host', ELMA_PROD_TOKEN: 'prod-token' };
  for (const change of [{ deployEnv: prod }, { deployEnv: prod, allowProd: true }, { deployEnv: undefined }, { review: 'none' }]) {
    const d = buildDeclaration();
    d.tasks[0].web = { ...d.tasks[0].web, review: 'readback', ...change };
    assert.throws(() => validateDeclaration(JSON.parse(JSON.stringify(d))), /review/);
  }
  const { Store } = await import('../../src/supervisor/store.mjs');
  const { Controller } = await import('../../src/supervisor/controller.mjs');
  const { campaignStart } = await import('../../src/supervisor/api.mjs');
  const governanceRoot = governanceWith(t, { buildOrigins: [DEV, 'https://live.example.invalid'], deployEnv: true });
  const envFile = join(governanceRoot, '..', 'deploy.env');
  writeFileSync(envFile, Object.entries(FAKE).map(([ref, value]) => `${ref.toUpperCase().replace(/[^A-Z0-9]/g, '_')}='${value}'`).join('\n'));
  const chrome = join(governanceRoot, '..', 'chrome');
  mkdirSync(join(chrome, '155.0.8059.39'), { recursive: true });
  writeFileSync(join(chrome, 'chrome.exe'), '');
  const roles = async ({ implement = ['report-readback'], readbackReview = true, review = 'readback', verify = ['accept-report-criterion'], buildPage = null }) => {
    const env = environment({ scenario: { implement, verify },
      config: { governanceRoot, readbackReview, browserLogin: { credentialStore: { kind: 'env-file', path: envFile }, profiles: [] },
        deployTool: { elmaWorktree: join(chrome, 'platform'), elmaTaskId: 'aiworks-deploy', packer: { command: [join(chrome, 'packer.exe')], hostEnv: 'PACKER_HOST', tokenEnv: 'PACKER_TOKEN' } } } });
    const store = new Store(join(env.dataDir, 'supervisor.db')), d = buildDeclaration();
    if (review) d.tasks[0].web.review = review;
    if (buildPage) d.tasks[0].web.urls.push(buildPage);
    campaignStart(store, d);
    const controller = new Controller({ store, config: { ...env.config, commands: { ...env.config.commands, chrome: [join(chrome, 'chrome.exe')] } }, dataDir: env.dataDir, fault: null });
    try {
      await runUntil(controller, store, d.campaignId, (c) => c.control === 'finished');
      const task = store.task(d.campaignId, 'W1');
      assert.equal(task.state, 'done');
      return { roles: env.calls().map((call) => call.role), verification: task.verification };
    } finally { controller.release(); store.close(); env.cleanup(); }
  };
  const proved = await roles({});
  assert.deepEqual(proved.roles, ['implement']);
  assert.equal(proved.verification.method, 'deploy-readback');
  assert.equal(proved.verification.readback[0].files, 3);
  // Without the switch, the request or the match, or with a page the deploy tool did not name, the verifier looks.
  for (const change of [{ readbackReview: false }, { review: null }, { implement: ['report-readback-differs'] }, { buildPage: 'https://live.example.invalid/' }]) {
    assert.deepEqual((await roles(change)).roles, ['implement', 'verify'], JSON.stringify(change));
  }
  // A match after a rejection does not close the verifier's findings: it looks again.
  const repaired = await roles({ implement: ['report-readback-differs', 'report-readback'], verify: ['reject', 'accept-report-criterion'] });
  assert.deepEqual(repaired.roles, ['implement', 'verify', 'implement', 'verify']);
});
