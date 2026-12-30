// Critical integration: the production tick releases finished projects using
// their own standing authority, exact verifier evidence and real contained commands.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { saveSettings } from '../../src/supervisor/project-settings.mjs';
import { Controller } from '../../src/supervisor/controller.mjs';
import { campaignStart, campaignStatus } from '../../src/supervisor/api.mjs';
import { releasePass } from '../../src/supervisor/release/controller.mjs';
import { supervisorSnapshot } from '../../src/dashboard/supervisor.mjs';
import { authorityChange, authorityPaths } from '../../src/supervisor/release/authority-path.mjs';
import { observeGrant, readProjectGrant } from '../../src/supervisor/release/grant-source.mjs';
import { parseAuthorization } from '../../src/supervisor/release/authorization.mjs';
import { acquireLock, setReviewOnly } from '../../src/supervisor/release/state.mjs';
import { declaration, GOVERNANCE, skipWithoutSqlite } from './helpers.mjs';

function git(dir, ...args) {
  const out = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf8', windowsHide: true });
  assert.equal(out.status, 0, out.stderr); return out.stdout.trim();
}
const day = (at) => new Date(at).toISOString().slice(0, 10);
function grant(project, now) {
  return { schema: 'aiworks-release-authorization/1', project, version: 1, revoked: false,
    approval: 'https://github.com/example-org/approvals/issues/1', grantedAt: day(now - 86400000), expiresAt: day(now + 30 * 86400000),
    classes: { 'app-code': ['app.txt', 'src/**'], docs: ['docs/**'], permissions: ['deploy/AGENTS.md'] },
    destinations: [{ id: 'prod', environment: 'prod', kind: 'deploy', changeClasses: ['app-code', 'docs'], rollback: 'automatic', checkWindowMinutes: 1,
      commands: Object.fromEntries(['deploy', 'observe', 'check', 'rollback'].map((name) => [name, `ops/${name}.mjs`])) }] };
}
function rig(t) {
  const root = mkdtempSync(join(tmpdir(), 'aiworks-release-loop-')), dataDir = join(root, 'data'), governance = join(root, 'governance');
  mkdirSync(dataDir); cpSync(GOVERNANCE, governance, { recursive: true });
  const store = new Store(join(dataDir, 'supervisor.db'));
  const config = { release: { enabled: true }, governanceRoot: governance, repositories: {}, leaseMs: 30_000, integrationPollMs: 60000 };
  const r = { root, store, config, dataDir, governance, offset: 0, projects: [] };
  Object.defineProperty(r, 'clock', { get: () => Date.now() + r.offset, set: (value) => { r.offset = value - Date.now(); } });
  r.controller = () => new Controller({ store, config, dataDir, now: () => r.clock, fault: null });
  t.after(async () => { if (r.c) { await r.c.drainReleases(); r.c.release(); } store.close(); rmSync(root, { recursive: true, force: true }); });
  r.project = (id) => {
    const repo = join(root, id), site = join(root, id + '-site'), origin = join(root, id + '-origin.git');
    mkdirSync(repo); mkdirSync(site); mkdirSync(join(repo, 'ops')); mkdirSync(join(repo, 'deploy'));
    const contract = JSON.parse(readFileSync(join(governance, 'registry/projects/sampleapp.json'), 'utf8'));
    contract.id = id; contract.repository.github = `example-org/${id}`;
    const record = grant(id, r.clock);
    contract.governance.releaseAuthorization = { source: 'deploy/AGENTS.md', approval: record.approval, summary: 'Synthetic standing grant' };
    writeFileSync(join(governance, 'registry/projects', id + '.json'), JSON.stringify(contract));
    writeFileSync(join(repo, 'deploy/AGENTS.md'), JSON.stringify(record));
    const commands = {
      observe: `const live=json('live.json'); console.log('revision: '+live.revision); console.log('digest: '+live.digest); console.log('rollback-ready: '+live.digest);`,
      check: `process.exit(0);`,
      deploy: `write('previous.json',json('live.json')); write('live.json',{revision:process.argv[2],digest:'sha256:new'}); console.log('digest: sha256:new');`,
      rollback: `write('live.json',json('previous.json')); console.log('digest: '+json('previous.json').digest);`,
    };
    for (const [name, body] of Object.entries(commands)) writeFileSync(join(repo, `ops/${name}.mjs`),
      `import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
const at=n=>${JSON.stringify(site)}+'/'+n; const json=n=>JSON.parse(readFileSync(at(n),'utf8')); const write=(n,v)=>writeFileSync(at(n),JSON.stringify(v));
appendFileSync(at('calls.log'),${JSON.stringify(name + '\n')}); ${body}`);
    git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-qb', 'task'); writeFileSync(join(repo, 'app.txt'), 'verified artifact');
    mkdirSync(join(repo, 'src')); writeFileSync(join(repo, 'src', '\u05d0.mjs'), 'export const checked = true;');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'work'); const verified = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'main'); git(repo, 'merge', '--no-ff', '-qm', 'merge', 'task'); const merged = git(repo, 'rev-parse', 'HEAD');
    git(root, 'init', '-q', '--bare', origin); git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', 'origin', 'main');
    writeFileSync(join(site, 'live.json'), JSON.stringify({ revision: base, digest: 'sha256:old' }));
    config.repositories[`example-org/${id}`] = { path: repo, worktreeRoot: join(root, id + '-work') };
    const decl = declaration({ campaignId: id, tasks: [{ id: 'T1', issue: 1, title: 'app', deliverable: 'commit', goal: 'Update app',
      dependsOn: [], acceptance: ['artifact works'], references: ['AGENTS.md'] }] });
    decl.target.projectId = id; decl.target.repository = `example-org/${id}`;
    campaignStart(store, decl, r.clock);
    const report = 'synthetic verified report', reportDigest = createHash('sha256').update(report).digest('hex');
    const verification = { verdict: 'accepted', targetSha: verified, reportDigest, findings: [], gate: { exit: '0' },
      criteria: [{ criterion: 1, result: 'pass', check: 'synthetic local check', evidence: 'passed' }] };
    store.run("UPDATE tasks SET state='done', base_sha=?, head_sha=?, verified_sha=?, result=?, verification=? WHERE campaign_id=?", base, verified, verified,
      { result: 'resolved', report }, verification, id);
    store.run("UPDATE campaigns SET control='finished', status='ready' WHERE id=?", id);
    for (const kind of ['implement', 'verify']) store.insert('operations', { id: `${id}-${kind}`, campaign_id: id, task_id: 'T1', kind,
      seq: 1, idempotency_key: `${id}-${kind}`, lease_generation: 1, state: 'finished', session_id: `${id}-${kind}`, run_dir: root, workspace: repo,
      target_sha: kind === 'verify' ? verified : null, packet: {}, packet_digest: 'synthetic', outcome: { class: 'result', value: kind === 'verify' ? verification : { result: 'resolved' } },
      created_at: r.clock, updated_at: r.clock });
    store.journal(id, 'merged', { task: 'T1', sha: verified, mergeCommit: merged }, r.clock);
    const p = { id, repo, site, base, verified, merged, decl, record,
      calls: () => existsSync(join(site, 'calls.log')) ? readFileSync(join(site, 'calls.log'), 'utf8').trim().split('\n') : [] };
    r.projects.push(p); return p;
  };
  return r;
}

for (const native of [true, false]) test(`external merge needs the exact GitHub receipt and ${native ? 'campaign' : 'private'} acceptance before any deploy`, { skip: skipWithoutSqlite }, async (t) => {
  const r = rig(t), p = r.project('sample-site'), repository = p.decl.target.repository;
  const url = `https://github.com/${repository}/pull/42`, folder = join(r.dataDir, 'releases', 'reviews');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, p.merged + '.json'), response = join(r.root, 'response.json');
  const review = { repository, baseBranch: 'main', destination: 'prod', head: p.verified, mergeCommit: p.merged, from: p.base, pull: 42,
    grantDigest: createHash('sha256').update(JSON.stringify(p.record)).digest('hex'), implementer: 'author', verifier: 'reviewer',
    verdict: 'accepted', independent: true, ownerReserved: false, report: 'Synthetic independent review and full project check',
    gate: { sha: p.verified, exit: '0', cached: false } };
  r.store.run("DELETE FROM journal WHERE kind='merged'");
  if (native) {
    r.store.run("UPDATE tasks SET pr_url=?, blocked='held'", url);
    r.store.journal(p.id, 'merged-outside', { task: 'T1', sha: p.verified, url, base: p.merged }, r.clock);
  } else {
    r.store.run('UPDATE tasks SET head_sha=NULL, verified_sha=NULL');
    r.store.run('DELETE FROM operations');
  }
  const fake = join(r.root, 'read.mjs');
  writeFileSync(fake, `import {readFileSync} from 'node:fs'; console.log(readFileSync(${JSON.stringify(response)},'utf8'));`);
  const reply = (head) => writeFileSync(response, JSON.stringify({ html_url: url, merged: true, head: { sha: head },
    base: { ref: 'main' }, merge_commit_sha: p.merged }));
  r.config.commands = { gh: [process.execPath, fake] };
  r.config.merges = { delegatedTo: 'supervisor', repositories: [repository] };
  r.config.release.externalMerges = { [p.id]: { baseBranch: 'main', destination: 'prod' } };
  r.config.release.deployedRevisions = { [p.id]: { prod: p.base } };
  r.c = r.controller();
  const tick = async () => { r.clock += 61000; await releasePass(r.c); await r.c.drainReleases(); };
  reply(p.verified);
  await tick();
  if (native) {
    r.store.run('UPDATE tasks SET blocked=NULL');
    const protect = (version, protectedAreas) => saveSettings(r.store, { project: repository, expectedVersion: version,
      requestId: 'external-protect-' + version, settings: { protectedAreas } }, r.clock);
    protect(0, ['src']);
    await tick();
    assert.equal(r.store.get('SELECT id FROM releases'), null);
    protect(1, []);
  }
  else {
    for (const bad of [{ verifier: review.implementer }, { gate: { ...review.gate, cached: true } }, { head: p.base }, { ownerReserved: true }, { from: p.verified }]) {
      writeFileSync(file, JSON.stringify({ ...review, ...bad })); await tick();
    }
    writeFileSync(file, JSON.stringify(review));
    r.c.config.checkServices = [{ name: 'lab', enabled: false, projects: { [repository]: { required: true } } }];
    await tick();
    assert.equal(r.store.get("SELECT 1 FROM journal WHERE kind='release-merge-confirmed'"), null);
    r.c.config.checkServices = [];
    reply(p.base); await tick();
  }
  assert.deepEqual(p.calls(), []);
  reply(p.verified);
  if (!native) {
    const original = r.c.fetchBase.bind(r.c);
    let revoke = true;
    r.c.fetchBase = async (...args) => {
      if (revoke && args[3]?.fresh && r.store.get('SELECT id FROM releases')) {
        revoke = false;
        writeFileSync(file, '{}');
      }
      return original(...args);
    };
    await tick();
    assert.equal(revoke, false);
    assert.deepEqual(p.calls(), []);
    writeFileSync(file, JSON.stringify(review));
    const live = join(p.site, 'live.json'), old = readFileSync(live);
    writeFileSync(live, JSON.stringify({ revision: p.verified, digest: 'sha256:unreviewed' }));
    await tick();
    assert.deepEqual(p.calls(), ['observe']);
    writeFileSync(live, old);
  }
  await tick(); await tick();
  assert.equal(p.calls().filter((n) => n === 'deploy').length, 1, JSON.stringify(r.store.all("SELECT detail FROM journal WHERE kind='release-waiting'").map(x => x.detail.reason)));
  assert.equal(r.store.get('SELECT state FROM releases').state, 'accepted');
  assert.equal(JSON.parse(readFileSync(join(p.site, 'live.json'))).revision, p.merged);
  assert.equal(r.store.get("SELECT count(*) n FROM journal WHERE kind='merged'").n, 0);
});

test('a recorded descendant already deployed from main retires the old candidate without running any command', { skip: skipWithoutSqlite }, async (t) => {
  const r = rig(t), p = r.project('sample-site');
  git(p.repo, 'commit', '--allow-empty', '-qm', 'newer delivery');
  const deployed = git(p.repo, 'rev-parse', 'HEAD');
  git(p.repo, 'push', '-q', 'origin', 'main');
  r.config.release.deployedRevisions = { [p.id]: { prod: deployed } };
  r.c = r.controller();
  for (let i = 0; i < 2; i++) {
    r.clock += 61000;
    await releasePass(r.c);
    await r.c.drainReleases();
  }
  assert.deepEqual(p.calls(), []);
  assert.deepEqual(r.store.all('SELECT state FROM releases').map((row) => row.state), ['refused']);
  assert.equal(r.store.get("SELECT detail FROM journal WHERE kind='release-superseded'").detail.by, deployed);
});

test('the production continuation releases two finished projects exactly once and keeps their command work asynchronous', { skip: skipWithoutSqlite }, async (t) => {
  const r = rig(t), one = r.project('sample-one'), two = r.project('sample-two'); r.c = r.controller();
  const older = declaration({ campaignId: 'previous-wave', tasks: [{ id: 'T0', issue: 2, title: 'base project', deliverable: 'commit',
    goal: 'Validate base project', dependsOn: [], acceptance: ['artifact works'], references: ['AGENTS.md'] }] });
  older.target = { ...one.decl.target };
  campaignStart(r.store, older, r.clock);
  const known = r.store.task(one.id, 'T1');
  r.store.run("UPDATE campaigns SET control='finished' WHERE id=?", older.campaignId);
  r.store.run("UPDATE tasks SET state='done', base_sha=?, head_sha=?, verified_sha=?, result=?, verification=? WHERE campaign_id=?",
    one.base, one.base, one.base, known.result, { ...known.verification, targetSha: one.base }, older.campaignId);
  r.store.journal(older.campaignId, 'merged', { task: 'T0', sha: one.base, mergeCommit: one.base }, r.clock);
  r.store.journal(older.campaignId, 'release-plan', { task: 'T0', sha: one.base, destinations: ['prod'],
    covered: [{ campaign: older.campaignId, task: 'T0', sha: one.base }] }, r.clock);
  for (const p of [one, two]) r.store.journal(p.id, 'merged', { task: 'OLD', sha: p.base, mergeCommit: p.base, reconciled: true }, r.clock);
  for (let n = 0; n < 2; n++) {
    await releasePass(r.c);
    assert.ok(r.c.releaseJob, JSON.stringify(r.store.all("SELECT detail FROM journal WHERE kind='release-waiting'")));
    if (n === 0) {
      const p = [one, two].find((item) => item.id === r.c.releaseJob.campaignId);
      const planned = r.store.get('SELECT * FROM releases WHERE campaign_id=?', p.id);
      acquireLock(r.store, planned.id, { lease: { instanceId: r.c.instanceId, generation: r.c.held.get(p.id) }, now: r.clock,
        recheck: () => ({ eligible: true, inputs: { grantDigest: planned.grant_digest } }) });
      // The owner renews authority on main after the task was merged and after
      // admission, before any forward intent. No new work commit is needed.
      writeFileSync(join(p.repo, 'deploy/AGENTS.md'), JSON.stringify({ ...p.record, version: 2 }));
      git(p.repo, 'add', '.'); git(p.repo, 'commit', '-qm', 'owner grant renewal'); git(p.repo, 'push', '-q', 'origin', 'main');
    }
    // The pass returns with a pending command job; unrelated controller work can continue.
    const running = r.c.releaseJob.promise;
    r.clock += 1000; await new Promise((done) => setTimeout(done, 1200));
    assert.equal(r.store.all('SELECT * FROM release_activity').length, 1);
    await running;
  }
  for (const p of [one, two]) {
    assert.deepEqual(JSON.parse(readFileSync(join(p.site, 'live.json'), 'utf8')), { revision: p.merged, digest: 'sha256:new' });
    assert.equal(p.calls().filter((n) => n === 'deploy').length, 1);
    assert.equal(campaignStatus(r.store, p.id, r.clock, { config: r.config }).release.complete, true);
  }
  r.c.release(); r.c = r.controller();
  for (let n = 0; n < 4; n++) { r.clock += 61000; await releasePass(r.c); await r.c.drainReleases(); }
  assert.equal(r.store.all('SELECT * FROM releases').length, 2);
  assert.equal(r.store.all("SELECT * FROM journal WHERE kind='release-grant-renewed'").length, 1);
  assert.equal(r.store.all('SELECT * FROM release_activity').length, 0);
  for (const p of [one, two]) assert.equal(p.calls().filter((n) => n === 'deploy').length, 1);
  assert.equal(campaignStatus(r.store, older.campaignId, r.clock, { config: r.config }).release.complete, true,
    'the accepted successor delivers included work from an earlier campaign');
  writeFileSync(join(r.dataDir, 'config.json'), JSON.stringify(r.config));
  const mode = (p) => supervisorSnapshot(r.dataDir, r.clock).settings.releases.find((item) => item.repository === p.decl.target.repository).mode;
  const currentGrant = (p) => JSON.parse(readFileSync(join(p.repo, 'deploy/AGENTS.md'), 'utf8'));
  assert.equal(mode(one), 'auto-release');
  setReviewOnly(r.store, { project: one.id, destination: 'prod', grantVersion: currentGrant(one).version, now: r.clock });
  assert.equal(mode(one), 'review-only');
  assert.equal(mode(two), 'auto-release');
  writeFileSync(join(two.repo, 'deploy/AGENTS.md'), JSON.stringify({ ...currentGrant(two), classes: { 'app-code': ['app.txt'] } }));
  git(two.repo, 'add', 'deploy/AGENTS.md'); git(two.repo, 'commit', '-qm', 'change grant without raising its version'); git(two.repo, 'push', '-q', 'origin', 'main');
  r.clock += 61000;
  await releasePass(r.c);
  assert.equal(mode(two), 'review-only');
});

test('a project given a grant before its first merge has its grant recorded on the first pass, so no cached gate is offered', { skip: skipWithoutSqlite }, async (t) => {
  const r = rig(t), fresh = r.project('sample-fresh'); r.c = r.controller();
  r.store.run("DELETE FROM journal WHERE kind = 'merged' AND campaign_id = ?", fresh.id);
  await releasePass(r.c);
  assert.ok(!r.c.releaseJob, 'nothing is released without a merge');
  assert.equal(r.store.get('SELECT revoked FROM release_grants WHERE project = ?', fresh.id)?.revoked, 0);
  writeFileSync(join(r.dataDir, 'config.json'), JSON.stringify(r.config));
  const mode = (now) => supervisorSnapshot(r.dataDir, now).settings.releases.find((item) => item.repository === fresh.decl.target.repository).mode;
  assert.equal(mode(r.clock), 'auto-release');
  assert.equal(mode(Date.parse(fresh.record.expiresAt)), 'review-only');
  r.store.run('UPDATE release_grants SET revoked = 1 WHERE project = ?', fresh.id);
  assert.equal(mode(r.clock), 'review-only');
});

test('ordinary worker changes cannot amend standing release authority and grant versions cannot regress or revive', (t) => {
  const r = rig(t), p = r.project('sample-grant'); r.c = r.controller();
  writeFileSync(join(p.repo, 'deploy/AGENTS.md'), JSON.stringify({ ...p.record, version: 2 }));
  git(p.repo, 'add', '.'); git(p.repo, 'commit', '-qm', 'unauthorized grant change');
  assert.ok(authorityChange(r.c, p.decl, p.repo, p.merged, git(p.repo, 'rev-parse', 'HEAD')));
  const pointer = { project: p.id, source: 'deploy/AGENTS.md', approval: p.record.approval };
  const observe = (record) => { const bytes = Buffer.from(JSON.stringify(record)); return observeGrant(r.store, pointer,
    { ...parseAuthorization(bytes, { project: p.id, now: r.clock }), bytes }, r.clock); };
  assert.equal(observe(p.record).reason, undefined);
  assert.ok(observe({ ...p.record, destinations: [] }).reason);
  assert.ok(observe({ ...p.record, revoked: true }).reason);
  assert.ok(observe(p.record).reason, 'revocation survives seeing the older non-revoked bytes');
  assert.equal(observe({ ...p.record, version: 2 }).reason, undefined);
  assert.ok(observe(p.record).reason, 'an older grant cannot return');
});

test('a release pointer removed or replaced while the release base is read authorizes nothing', { skip: skipWithoutSqlite }, async (t) => {
  const r = rig(t), p = r.project('sample-pointer'); r.c = r.controller();
  const ctx = { id: p.id, generation: r.store.acquireLease(p.id, r.c.instanceId, r.clock, 60_000).generation };
  const file = join(r.governance, 'registry/projects', p.id + '.json'), registered = readFileSync(file, 'utf8');
  const read = r.c.fetchBase.bind(r.c);
  let change = null;
  // The owner changes the registered pointer after it was resolved, while the base read is still awaited.
  r.c.fetchBase = async (...args) => { const result = await read(...args); change?.(); return result; };
  const grantFor = () => readProjectGrant(r.c, ctx, p.decl, { path: p.repo });
  assert.equal((await grantFor()).reason, undefined, 'the unchanged pointer authorizes its grant');
  const rewrite = (edit) => () => { const contract = JSON.parse(registered); edit(contract.governance); writeFileSync(file, JSON.stringify(contract)); };
  for (const edit of [(g) => { delete g.releaseAuthorization; }, (g) => { g.releaseAuthorization.approval = 'https://github.com/example-org/approvals/issues/2'; },
    (g) => { g.releaseAuthorization.source = 'deploy/OTHER.md'; }]) {
    writeFileSync(file, registered);
    change = rewrite(edit);
    const grant = await grantFor();
    assert.match(grant.reason ?? '', /changed while the release base was read/);
    assert.equal(grant.record, undefined, 'no grant record reaches a deployment');
  }
});

test('the current registry keeps the owner policy and machine record separate and treats omitted executor as owner', { skip: skipWithoutSqlite }, async (t) => {
  const r = rig(t), p = r.project('sample-executor');
  r.c = r.controller();
  const ctx = { id: p.id, generation: r.store.acquireLease(p.id, r.c.instanceId, r.clock, 60000).generation };
  const read = () => readProjectGrant(r.c, ctx, p.decl, { path: p.repo });
  assert.equal((await read()).record.project, p.id);
  const schemaFile = join(r.governance, 'schemas/project-contract.schema.json');
  const schema = JSON.parse(readFileSync(schemaFile, 'utf8'));
  Object.assign(schema.$defs.releaseAuthorization.properties, {
    executor: { enum: ['owner', 'aiworks'] }, record: { $ref: '#/$defs/projectPath' },
  });
  writeFileSync(schemaFile, JSON.stringify(schema));
  const file = join(r.governance, 'registry/projects', p.id + '.json');
  const contract = JSON.parse(readFileSync(file, 'utf8')), pointer = contract.governance.releaseAuthorization;
  const save = () => writeFileSync(file, JSON.stringify(contract));
  assert.equal((await read()).ownerManaged, true);
  pointer.record = pointer.source + '#release-record';
  pointer.source = 'AGENTS.md#release';
  pointer.executor = 'aiworks';
  save();
  assert.deepEqual(authorityPaths(r.c, p.decl).sort(), ['AGENTS.md', 'deploy/AGENTS.md']);
  assert.equal((await read()).record.project, p.id);
  pointer.executor = 'owner';
  save();
  assert.equal((await read()).ownerManaged, true);
  await releasePass(r.c);
  assert.equal(r.store.get('SELECT COUNT(*) AS n FROM releases').n, 0);
});

test('after an integration repair a candidate is classified by its own change, while preflight still classifies everything since the live revision', { skip: skipWithoutSqlite }, async (t) => {
  const r = rig(t), p = r.project('sample-repair'); r.c = r.controller();
  writeFileSync(join(p.site, 'live.json'), JSON.stringify({ revision: p.merged, digest: 'sha256:old' }));
  // The task changes one docs file; meanwhile another merge lands an unclassified file on main, and the integration
  // repair merges main into the task branch. task.base_sha is the branch head before that repair.
  git(p.repo, 'checkout', '-qb', 'docs-task'); mkdirSync(join(p.repo, 'docs'));
  writeFileSync(join(p.repo, 'docs/guide.md'), 'docs only'); git(p.repo, 'add', '.'); git(p.repo, 'commit', '-qm', 'docs');
  const before = git(p.repo, 'rev-parse', 'HEAD');
  git(p.repo, 'checkout', '-q', 'main'); mkdirSync(join(p.repo, 'web'));
  writeFileSync(join(p.repo, 'web/page.js'), 'other merge'); git(p.repo, 'add', '.'); git(p.repo, 'commit', '-qm', 'other merge');
  git(p.repo, 'checkout', '-q', 'docs-task'); git(p.repo, 'merge', '--no-ff', '-qm', 'integration repair', 'main');
  const verified = git(p.repo, 'rev-parse', 'HEAD');
  git(p.repo, 'checkout', '-q', 'main'); git(p.repo, 'merge', '--no-ff', '-qm', 'merge', 'docs-task');
  const merged = git(p.repo, 'rev-parse', 'HEAD'); git(p.repo, 'push', '-q', 'origin', 'main');
  const task = r.store.task(p.id, 'T1');
  r.store.run('UPDATE tasks SET base_sha=?, head_sha=?, verified_sha=?, verification=? WHERE campaign_id=?', before, verified, verified,
    { ...task.verification, targetSha: verified }, p.id);
  r.store.run("UPDATE operations SET target_sha=? WHERE campaign_id=? AND kind='verify'", verified, p.id);
  r.store.journal(p.id, 'merged', { task: 'T1', sha: verified, mergeCommit: merged }, r.clock);
  await releasePass(r.c);
  const planned = r.store.get('SELECT * FROM releases WHERE campaign_id=?', p.id);
  assert.ok(planned, JSON.stringify(r.store.all("SELECT detail FROM journal WHERE kind='release-waiting'")));
  await r.c.drainReleases();
  const after = r.store.get('SELECT state, reason FROM releases WHERE id=?', planned.id);
  assert.equal(after.state, 'eligible');
  assert.match(after.reason ?? '', /unclassified: web\/page\.js/);
  assert.equal(p.calls().filter((n) => n === 'deploy').length, 0, 'the other merge is not deployed by a docs lane');
});
