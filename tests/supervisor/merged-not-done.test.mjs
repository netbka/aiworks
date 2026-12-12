// A step AIWorks ended as not done (AW-017) whose head is merged outside AIWorks later settles its follow-up item; one
// whose head is not merged keeps it open. Workers are played by the test through the controller's own result path
// (applyOutcome). No model, network or GitHub call: a disposable git origin and the synthetic gh of helpers.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { campaignStart } from '../../src/supervisor/api.mjs';
import { Controller } from '../../src/supervisor/controller.mjs';
import { item } from '../../src/supervisor/work-list.mjs';
import { settleTwinsPass } from '../../src/supervisor/settle-twins.mjs';
import { declaration, environment } from './helpers.mjs';

const git = (cwd, ...args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};
const step = (id, issue) => ({ id, issue, title: `step ${id}`, deliverable: 'commit', goal: `Add ${id}.txt.`,
  dependsOn: [], acceptance: [`${id}.txt exists`], references: ['AGENTS.md'] });

test('a not-done step whose head is merged later closes its follow-up, also a commit only an unresolved result left; an unmerged one, a base commit, another step\'s commit or an earlier part of the work keeps it open', async (t) => {
  const env = environment();
  const store = new Store(join(env.dataDir, 'supervisor.db'));
  let now = Date.now();
  const controller = new Controller({ store, config: env.config, dataDir: env.dataDir, now: () => now, fault: null });
  controller.launch = async () => {}; // the test plays the worker; nothing is spawned
  t.after(() => { controller.release(); store.close(); env.cleanup(); });
  const camps = { M: 'camp-merged', K: 'camp-kept', B: 'camp-base-head', E: 'camp-evidence-unavailable', D: 'camp-dependency', P: 'camp-partial' };
  campaignStart(store, declaration({ campaignId: camps.M, tasks: [step('M1', 601)] }));
  campaignStart(store, declaration({ campaignId: camps.K, tasks: [step('K1', 602)] }));
  campaignStart(store, declaration({ campaignId: camps.B, tasks: [step('B1', 603)] }));
  campaignStart(store, declaration({ campaignId: camps.E, tasks: [step('E1', 604)] }));
  campaignStart(store, declaration({ campaignId: camps.D, tasks: [step('D1', 605)] }));
  campaignStart(store, declaration({ campaignId: camps.P, tasks: [step('P1', 606)] }));
  // F ends not done; T, another campaign for the same work under its own issue, finishes it and publishes a pull request.
  const sameWork = (campaignId, issue) => ({ ...declaration({ campaignId, tasks: [step('F1', issue)] }), purpose: 'Add F1 for request 7' });
  campaignStart(store, sameWork('camp-first', 607), now);
  campaignStart(store, sameWork('camp-twin', 608), now);
  campaignStart(store, sameWork('camp-twin-unmerged', 609), now);
  // And one whose base branch no longer exists on the remote; its base is the first to be read.
  const gone = sameWork('camp-gone', 610);
  campaignStart(store, { ...gone, target: { ...gone.target, baseBranch: 'feature-gone' } }, now);
  await controller.tick();

  const heads = {}, unresolved = ['E', 'D', 'P'];
  for (const [key, id] of Object.entries(camps)) {
    const ctx = { id, generation: controller.held.get(id) };
    const [op] = store.openOperations(id);
    assert.equal(op?.kind, 'implement');
    if (key === 'B') {
      // The worker does no work of its own: it moves onto a newer base commit and reports that as its head.
      git(env.repo, 'fetch', '-q', 'origin', 'main');
      git(env.repo, 'checkout', '-q', '--detach', 'FETCH_HEAD');
      writeFileSync(join(env.repo, 'later.txt'), 'later\n');
      git(env.repo, 'add', '-A'); git(env.repo, 'commit', '-qm', 'a later base commit');
      git(env.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
      heads[key] = git(env.repo, 'rev-parse', 'HEAD');
      git(env.repo, 'checkout', '-q', 'main');
      git(op.workspace, 'reset', '-q', '--hard', heads[key]);
    } else if (key === 'D') {
      // The worker only brings in M's commit, does no work of its own and reports that commit.
      heads[key] = heads.M;
      git(op.workspace, 'merge', '-q', '--ff-only', heads.M);
    } else {
      const commit = (name) => {
        writeFileSync(join(op.workspace, `${name}.txt`), `${name}\n`);
        git(op.workspace, 'add', '-A'); git(op.workspace, 'commit', '-qm', `work for ${name}`);
        return git(op.workspace, 'rev-parse', 'HEAD');
      };
      heads[key] = commit(key);
      // P reports its first half; the second half is on its branch too.
      if (key === 'P') commit('P-second-half');
    }
    // E, D and P return no resolved result, so the step gets no head from them.
    controller.applyOutcome(ctx, op, { class: 'result', receipt: { sessionId: op.session_id },
      value: unresolved.includes(key) ? { result: 'evidence-unavailable', summary: 'could not check the change', headSha: heads[key] }
        : { result: 'resolved', summary: 'implemented', headSha: heads[key], report: `# Report for ${key}` } });
    // AIWorks gives up on the step before it is verified: it ends as not done with a follow-up item.
    controller.fenced(ctx, () => controller.settleStopped(ctx, store.task(id, `${key}1`), 'stalled', now));
    assert.equal(store.task(id, `${key}1`).state, 'cancelled');
    assert.equal(store.task(id, `${key}1`).head_sha, unresolved.includes(key) ? null : heads[key]);
  }
  const ops = { first: store.openOperations('camp-first')[0], twin: store.openOperations('camp-twin')[0], unmerged: store.openOperations('camp-twin-unmerged')[0] };
  writeFileSync(join(ops.twin.workspace, 'F1.txt'), 'F1\n');
  git(ops.twin.workspace, 'add', '-A'); git(ops.twin.workspace, 'commit', '-qm', 'work for F1');
  heads.T = git(ops.twin.workspace, 'rev-parse', 'HEAD');
  for (const op of Object.values(ops)) store.updateOperation(op.id, { state: 'finished' }, now);
  const first = { id: 'camp-first', generation: controller.held.get('camp-first') };
  controller.fenced(first, () => controller.settleStopped(first, store.task('camp-first', 'F1'), 'stalled', now));
  for (const [id, sha, pull] of [['camp-gone', heads.K, 9], ['camp-twin-unmerged', heads.K, 8], ['camp-twin', heads.T, 7]]) {
    store.patch('tasks', { campaign_id: id, task_id: 'F1' }, store.task(id, 'F1').version,
      { state: 'done', head_sha: sha, verified_sha: sha, pr_url: `https://github.com/example-org/sampleapp/pull/${pull}`, verification: {} }, now);
    store.journal(id, 'published', { task: 'F1', sha }, now);
  }

  const itemOf = (id) => store.all("SELECT detail FROM journal WHERE campaign_id = ? AND kind = 'step-not-done'", id)[0].detail.item;
  const items = { M: itemOf(camps.M), K: itemOf(camps.K), B: itemOf(camps.B), E: itemOf(camps.E), D: itemOf(camps.D), P: itemOf(camps.P), F: itemOf('camp-first') };
  now += controller.config.integrationPollMs + 1;
  await controller.tick();
  assert.equal(store.campaign(camps.M).control, 'finished');
  assert.equal(item(store, items.M).state, 'open', 'nothing was merged yet');
  assert.equal(store.campaign('camp-twin').control, 'finished');
  assert.equal(item(store, items.F).state, 'open', 'the same work published elsewhere is not in main yet');

  // While the remote does not answer, one pass waits for one read, and the next ones leave a base that failed alone.
  now += 10 * controller.config.integrationPollMs;
  const { fetchBase } = controller, reads = [];
  for (let i = 0; i < 3; i++) {
    now += controller.config.integrationPollMs + 1;
    reads.push([]);
    controller.fetchBase = async (path, base) => { reads[i].push(base); return { ok: false, sha: null, failure: 'fetch-timeout' }; };
    await settleTwinsPass(controller);
  }
  assert.deepEqual(reads.map((bases) => bases.length), [1, 1, 0]);
  assert.deepEqual(reads.flat().sort(), ['feature-gone', 'main']);
  controller.fetchBase = fetchBase;
  now += 10 * controller.config.integrationPollMs;

  // Someone merges M's and E's branches and P's first half into main by hand, outside AIWorks.
  git(env.repo, 'fetch', '-q', 'origin', 'main');
  git(env.repo, 'checkout', '-q', '--detach', 'FETCH_HEAD');
  git(env.repo, 'merge', '-q', '--no-ff', '-m', 'Merge step M1 by hand', heads.M);
  git(env.repo, 'merge', '-q', '--no-ff', '-m', 'Merge step E1 by hand', heads.E);
  git(env.repo, 'merge', '-q', '--no-ff', '-m', 'Merge the first half of step P1 by hand', heads.P);
  git(env.repo, 'merge', '-q', '--no-ff', '-m', 'Merge the pull request of F1 by hand', heads.T);
  git(env.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  git(env.repo, 'checkout', '-q', 'main');

  for (let i = 0; i < 2; i++) { now += controller.config.integrationPollMs + 1; await controller.tick(); }
  assert.equal(item(store, items.M).state, 'closed', 'the merged step settles its follow-up');
  assert.deepEqual(store.all("SELECT detail FROM journal WHERE campaign_id = ? AND kind = 'not-done-merged'", camps.M).map((row) => row.detail.sha), [heads.M], 'recorded once');
  assert.equal(store.task(camps.M, 'M1').state, 'cancelled', 'the step itself is not rewritten');
  assert.equal(item(store, items.E).state, 'closed', 'work that only an evidence-unavailable result left settles it too');
  assert.equal(item(store, items.D).state, 'open', 'another step\'s merged commit is no work of this one');
  assert.equal(item(store, items.P).state, 'open', 'a merged first half does not finish the step');
  assert.equal(item(store, items.F).state, 'closed', 'the same work merged by hand from another campaign settles it, also behind a twin whose base branch is gone');
  assert.equal(item(store, items.K).state, 'open', 'the unmerged step keeps its follow-up');
  assert.equal(item(store, items.B).state, 'open', 'a base commit reported as the head is no work of the step');
});
