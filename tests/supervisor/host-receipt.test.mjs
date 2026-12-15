// AW-026 (aiworks#61): in a repository with a required test host, only that host's pass receipt of the exact commit and
// tree counts as its full check, for a verification and for a merge. Fictional service, repository and certificate;
// synthetic store; no network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/supervisor/store.mjs';
import { expectedReceipt, hostDecision, mergeReceiptProblem, receiptOutcome, receiptProblem, REQUESTED, requestRecord, requiredService,
  serviceOrigin } from '../../src/supervisor/host-receipt.mjs';
import { declaration, skipWithoutSqlite } from './helpers.mjs';

const REPOSITORY = 'example-org/sampleapp';
const SHA = 'a'.repeat(40), TREE = 'b'.repeat(40);
const service = (name, address, caFile) => ({ name, kind: 'remote-gate-http', baseUrl: `https://${address}:4319`, caFile, sources: true,
  projects: { [REPOSITORY]: { projectId: 'sampleapp', profile: 'full', required: true } } });

function fixture(t, { withStore = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aiworks-host-receipt-'));
  const store = withStore ? new Store(join(dir, 'supervisor.db')) : null;
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  store?.insert('campaigns', { id: 'test-campaign', controller_id: 'aiworks-supervisor/test-campaign', scope_digest: 'a'.repeat(64), authorization_version: 1,
    declaration: declaration(), control: 'registered', status: 'active', next_action: 'x', next_wakeup_at: null, blocker: null, version: 1, created_at: now, updated_at: now });
  writeFileSync(join(dir, 'lab-ca.crt'), 'fictional lab CA\n');
  writeFileSync(join(dir, 'other-ca.crt'), 'fictional other CA\n');
  const config = { checkServices: [service('lab', '192.0.2.10', 'lab-ca.crt')] };
  const host = requiredService(config, REPOSITORY, dir);
  // The receipt the caller records for an exact pass of the required host.
  const pass = { service: 'lab', origin: serviceOrigin(host), project: 'sampleapp', profile: 'full', sha: SHA, commitSha: SHA, tree: TREE,
    state: 'passed', exitCode: 0, command: ['npm', 'run', 'check'], summary: 'the full gate passed on the exact commit' };
  return { dir, config, host, pass, store };
}

test('only the exact pass of the required test host counts: another service or origin, commit, tree, command or a failed gate does not', (t) => {
  const { dir, host, pass } = fixture(t);
  const expected = expectedReceipt(host, REPOSITORY, { sha: SHA, tree: TREE });
  assert.equal(receiptProblem(pass, expected), null, 'the exact pass counts');
  assert.deepEqual(receiptOutcome(pass, expected), { passed: true });
  const otherOrigin = serviceOrigin(requiredService({ checkServices: [service('lab', '192.0.2.10', 'other-ca.crt')] }, REPOSITORY, dir));
  const refused = {
    'no receipt': null,
    'another service': { ...pass, service: 'lab-2' },
    'another origin (another pinned CA under the same name)': { ...pass, origin: otherOrigin },
    'another address under the same name': { ...pass, origin: serviceOrigin({ ...host, baseUrl: 'https://192.0.2.20:4319' }) },
    'another requested commit': { ...pass, sha: 'c'.repeat(40) },
    'another checked-out commit': { ...pass, commitSha: 'c'.repeat(40) },
    'another tree': { ...pass, tree: 'd'.repeat(40) },
    'another command': { ...pass, command: ['npm', 'test'] },
    'no command': { ...pass, command: null },
    'a failed gate': { ...pass, state: 'test_failure', exitCode: 1 },
    'a pass with a non-zero exit': { ...pass, exitCode: 1 },
    'an environment failure': { ...pass, state: 'environment_failure', exitCode: null },
  };
  for (const [why, receipt] of Object.entries(refused)) {
    assert.ok(receiptProblem(receipt, expected), `${why} does not count`);
    assert.equal(receiptOutcome(receipt, expected).passed, undefined, `${why} is no pass`);
  }
  // A counted failure of exactly this commit goes to repair; a failure from elsewhere only asks the host again.
  assert.ok(receiptOutcome(refused['a failed gate'], expected).failed);
  assert.ok(receiptOutcome({ ...refused['a failed gate'], tree: 'd'.repeat(40) }, expected).waiting);
});

test('the merge gate refuses a tree of a repository with a required test host that host has not passed', { skip: skipWithoutSqlite }, (t) => {
  const { dir, config, pass, store } = fixture(t, { withStore: true });
  const now = Date.now();
  const merge = (repository = REPOSITORY, tree = TREE) => mergeReceiptProblem(store, config, dir, { campaignId: 'test-campaign', repository, sha: SHA, tree });

  assert.match(merge() ?? '', /test host lab/, 'no receipt: not merged');
  store.journal('test-campaign', 'check-service-result', { ...pass, tree: 'd'.repeat(40) }, now);
  assert.ok(merge(), 'a pass of another tree: not merged');
  store.journal('test-campaign', 'check-service-result', { ...pass, state: 'test_failure', exitCode: 1 }, now + 1);
  assert.ok(merge(), 'a failed gate of this tree: not merged');
  store.journal('test-campaign', 'check-service-result', pass, now + 2);
  assert.equal(merge(), null, 'the exact pass of the required host: merged');
  assert.ok(merge(REPOSITORY, 'd'.repeat(40)), 'that pass proves no other tree');
  assert.equal(merge('example-org/otherapp'), null, 'a repository without a required test host keeps its usual merge gate');
});

test('a verified head without a receipt is asked of the required test host, never floods it, and ends as not done after 24 hours', { skip: skipWithoutSqlite }, (t) => {
  const { host, pass, store } = fixture(t, { withStore: true });
  const HOUR = 3600_000, start = Date.now();
  // The merge gate's own wait for this head (merge.mjs hostHold), as for a head verified before the host was required.
  const decide = (now) => hostDecision(store, { campaignId: 'test-campaign', host, repository: REPOSITORY, sha: SHA, tree: TREE,
    series: (detail) => detail.purpose === 'merge-gate' && detail.task === 'T1', now, recheckMs: 5 * 60_000, limitMs: 24 * HOUR });
  const ask = (attempt, at) => store.journal('test-campaign', REQUESTED, requestRecord(host, REPOSITORY, { task: 'T1', sha: SHA, path: null, purpose: 'merge-gate', attempt }), at);

  assert.equal(decide(start).request, 1, 'asked at once');
  ask(1, start);
  assert.equal(decide(start + HOUR).request, null, 'no second job while the first has no answer');
  store.journal('test-campaign', 'check-service-result', { ...pass, state: 'environment_failure', exitCode: null, attempt: 1 }, start + 2 * HOUR);
  assert.equal(decide(start + 2 * HOUR + 60_000).request, null, 'an answer that did not count is asked again only after a pause');
  assert.equal(decide(start + 2 * HOUR + 5 * 60_000).request, 2);
  ask(2, start + 2 * HOUR + 5 * 60_000);
  store.journal('test-campaign', 'check-service-result', { ...pass, state: 'environment_failure', exitCode: null, attempt: 2 }, start + 3 * HOUR);
  assert.equal(decide(start + 3 * HOUR + 5 * 60_000).request, null, 'the pause grows');
  assert.equal(decide(start + 23 * HOUR).notDone, undefined, 'still waiting within the bound');
  assert.match(decide(start + 24 * HOUR).notDone ?? '', /24 hours/, 'ended as not done at the bound');
  // An unusable host (fail closed) is never passed and ends the same way; the local gate never stands in for it.
  const unusable = { name: 'lab', unusable: 'check service lab is switched off (enabled: false)', projects: {} };
  store.journal('test-campaign', 'check-service-result', pass, start + 4 * HOUR);
  assert.equal(hostDecision(store, { campaignId: 'test-campaign', host: unusable, repository: REPOSITORY, sha: SHA, tree: TREE,
    series: () => true, now: start + 25 * HOUR, recheckMs: 5 * 60_000, limitMs: 24 * HOUR }).passed, undefined);
  assert.equal(requiredService({ checkServices: [{ ...service('lab', '192.0.2.10', 'lab-ca.crt'), enabled: false }] }, REPOSITORY).unusable !== undefined, true);
});
