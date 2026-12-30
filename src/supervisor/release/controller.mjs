// Production continuation after the existing merge gate. Project commands and
// standing authority are project-specific; scheduling and crash recovery are not.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as git from '../adapters/git.mjs';
import { specsOf } from '../plan.mjs';
import { readJsonIfExists } from '../proc.mjs';
import { gateFailure } from '../gate.mjs';
import { credentialStoreFrom, releaseRoleReader } from './credential.mjs';
import { awaitingAcceptance, passedCheck, pendingChanges } from '../result-review.mjs';
import { authorityChange } from './authority-path.mjs';
import { deployAdapter } from './deploy.mjs';
import { evaluateEligibility, mergedEventReader } from './eligibility.mjs';
import { confirmExternal, externalDestination, externalProblem, outsideTask, tipParents } from './external.mjs';
import { pinGrant, pinnedGrant, projectReleasePointer, readProjectGrant } from './grant-source.mjs';
import { findInstructions, instructionsAdapter, INSTRUCTIONS_DESTINATION, pinInstructions, pinnedInstructions, publishRecord, treeReader } from './instructions.mjs';
import { releaseCommandsStopped, runReleaseCommand } from './runner.mjs';
import { acquireLock, createRelease, destinationState, nextStep, reconcile, release, releaseGate, releaseSwitches, runStep, TERMINAL } from './state.mjs';
import { followUp } from '../work-list.mjs';

const SOURCE = fileURLToPath(new URL('../../../', import.meta.url));
const POLL_MS = 60_000;
const leaseOf = (c, ctx) => ({ instanceId: c.instanceId, generation: ctx.generation });
const maintenance = (c) => existsSync(join(c.dataDir, '..', 'runtime-maintenance.lock')) || existsSync(join(c.dataDir, 'STOP'));
// The release pass polls every project each minute, including projects whose old campaigns name a repository AIWorks
// no longer keeps a checkout of. Their grant error is logged when it first appears or changes, not on every poll.
const grantErrors = new WeakMap();
const logGrantError = (c, project, message) => {
  if (!grantErrors.has(c)) grantErrors.set(c, new Map());
  const seen = grantErrors.get(c);
  if (seen.get(project) === message) return;
  seen.set(project, message);
  c.log(`release grant of ${project}: ${message}`);
};
const runGit = (c, repo, args) => git.exec(c.cmd.git, args, { cwd: repo.path, timeoutMs: 30_000 });
const ancestor = (c, repo, from, to) => Boolean(from && to && git.isAncestor({ git: c.cmd.git, path: repo.path, ancestor: from, descendant: to }));
/**
 * Before the live revision is read, a candidate is classified by its own change: from the point where the verified head
 * last took in the base branch, that is the merge base of the verified head and the main parent of the merge commit that
 * took it. After an integration repair, task.base_sha is the previous branch head, and a diff from it would count the
 * other merges that repair brought in (work item 109). The main parent alone is not enough: when other merges landed
 * after the repair, a diff from it would count their changes too, reversed. Only a two-parent merge whose second parent
 * is the verified head qualifies; anything else (a reconciled or fast-forward record) keeps task.base_sha. The live
 * revision, once read at preflight, is still what the release is classified against.
 */
function ownBase(c, repo, merged, sha) {
  if (!merged?.mergeCommit || !sha) return null;
  const parents = runGit(c, repo, ['rev-list', '--parents', '-n', '1', merged.mergeCommit]);
  const [, first, second, ...rest] = parents.ok ? parents.stdout.split(/\s+/) : [];
  if (!first || second !== sha || rest.length) return null;
  const common = runGit(c, repo, ['merge-base', first, sha]);
  return common.ok && /^[0-9a-f]{40}$/.test(common.stdout) ? common.stdout : null;
}
function authorityProblem(c, decl, repo, base, sha) {
  const common = runGit(c, repo, ['merge-base', base, sha]);
  if (!common.ok) throw new Error('The release authority boundary could not be checked');
  return authorityChange(c, decl, repo.path, common.stdout, sha);
}

function context(c, id) {
  const held = c.store.acquireLease(id, c.instanceId, c.now(), c.config.leaseMs, c.codeRevision);
  if (!held) return null;
  c.held.set(id, held.generation);
  return { id, generation: held.generation };
}

function newestMerge(c, project, repo, base) {
  if (!base) return null;
  const events = c.store.all("SELECT j.seq, j.campaign_id, j.detail FROM journal j JOIN campaigns c ON c.id = j.campaign_id " +
    "WHERE j.kind IN ('merged','release-merge-confirmed') AND json_extract(c.declaration, '$.target.projectId') = ? ORDER BY j.seq DESC", project);
  c.releaseOrderMemo ??= new Map();
  const key = `${project}:${base}:${events[0]?.seq ?? 0}`;
  if (c.releaseOrderMemo.has(key)) return c.releaseOrderMemo.get(key);
  let maxima = [];
  for (const event of events) {
    if (!ancestor(c, repo, event.detail.mergeCommit, base)) continue;
    if (maxima.some((item) => ancestor(c, repo, event.detail.mergeCommit, item.detail.mergeCommit))) continue;
    maxima = maxima.filter((item) => !ancestor(c, repo, item.detail.mergeCommit, event.detail.mergeCommit));
    maxima.push(event);
  }
  if (maxima.length > 1) throw new Error('The merged branches need one independently verified combined release revision');
  const newest = maxima[0] ?? null;
  c.releaseOrderMemo.set(key, newest);
  return newest;
}

function expectRelease(c, ctx, grant, task, repo) {
  const covered = [];
  for (const campaign of c.store.all("SELECT * FROM campaigns WHERE json_extract(declaration, '$.target.projectId') = ?", grant.record.project)) {
    const specs = specsOf(c.store, campaign.id, campaign.declaration);
    for (const item of c.store.tasks(campaign.id)) if (specs.get(item.task_id)?.deliverable === 'commit' && item.state === 'done' &&
        passedCheck(item, specs.get(item.task_id).acceptance) && ancestor(c, repo, item.verified_sha, task.verified_sha)) {
      covered.push({ campaign: campaign.id, task: item.task_id, sha: item.verified_sha });
    }
  }
  const detail = { task: task.task_id, sha: task.verified_sha, grantDigest: grant.digest, grantVersion: grant.record.version,
    grantedAt: grant.record.grantedAt, expiresAt: grant.record.expiresAt,
    destinations: grant.record.destinations.map((d) => d.id), covered };
  c.fenced(ctx, () => {
    const last = c.store.get("SELECT detail FROM journal WHERE campaign_id = ? AND kind = 'release-plan' ORDER BY seq DESC LIMIT 1", ctx.id)?.detail;
    if (JSON.stringify(last) !== JSON.stringify(detail)) c.store.journal(ctx.id, 'release-plan', detail, c.now());
  });
}

function recordCoverage(c, ctx, row) {
  if (row.state !== 'accepted') return;
  const plan = c.store.get("SELECT detail FROM journal WHERE campaign_id = ? AND kind='release-plan' AND json_extract(detail, '$.sha')=? ORDER BY seq DESC LIMIT 1",
    ctx.id, row.verified_sha)?.detail;
  if (!plan) return;
  // The successor's accepted artifact is durable proof for its included heads,
  // even when those tasks were assigned in earlier campaigns. Journal under
  // the successor lease; readers select coverage by its explicit provenance.
  c.fenced(ctx, () => {
    if (c.store.get("SELECT 1 FROM journal WHERE kind='release-covered' AND json_extract(detail, '$.release')=?", row.id)) return;
    c.store.journal(ctx.id, 'release-covered', { release: row.id, project: row.project, destination: row.destination,
      destinations: plan.destinations, covered: plan.covered, sha: row.verified_sha }, c.now());
  });
}

function waiting(c, ctx, task, destination, reason, eligibility = null) {
  c.fenced(ctx, () => {
    const detail = { task: task?.task_id ?? null, sha: task?.verified_sha ?? null, destination, reason, eligibility };
    const last = c.store.get("SELECT detail FROM journal WHERE campaign_id = ? AND kind = 'release-waiting' ORDER BY seq DESC LIMIT 1", ctx.id);
    if (JSON.stringify(last?.detail) !== JSON.stringify(detail)) c.store.journal(ctx.id, 'release-waiting', detail, c.now());
  });
}

// A campaign's past release plan describes that release. Settings needs the project's latest authority read, including failures.
function recordGrantCheck(c, ctx, decl, grant) {
  const project = decl.target.projectId;
  const detail = { project, repository: decl.target.repository.toLowerCase() };
  if (grant.reason || !grant.record) {
    const reason = grant.reason ?? '';
    detail.problem = grant.ownerManaged ? 'owner-managed-release'
      : reason.startsWith('there is no release record at ') ? 'grant-file-missing'
      : reason === 'Release authority is not a structured grant' || reason === 'the record is not valid JSON' ? 'invalid-grant-format'
      : 'grant-unavailable';
  } else {
    const { version, grantedAt, expiresAt, destinations } = grant.record;
    Object.assign(detail, { source: grant.pointer.source, authoritySource: grant.pointer.authoritySource, approval: grant.pointer.approval, digest: grant.digest, version, grantedAt, expiresAt,
      destinations: destinations.filter((d) => d.kind === 'deploy').map((d) => d.id) });
  }
  c.fenced(ctx, () => {
    const last = c.store.get(`SELECT j.kind, j.detail FROM journal j JOIN campaigns ca ON ca.id = j.campaign_id
      WHERE j.kind IN ('release-grant-checked','publish-skipped','publish-finished')
      AND lower(json_extract(ca.declaration, '$.target.repository')) = ? ORDER BY j.seq DESC LIMIT 1`, detail.repository);
    if (last?.kind !== 'release-grant-checked' || JSON.stringify(last.detail) !== JSON.stringify(detail)) c.store.journal(ctx.id, 'release-grant-checked', detail, c.now());
  });
}

async function checkedGrant(c, ctx, decl, repo, options) {
  let grant;
  try { grant = await readProjectGrant(c, ctx, decl, repo, options); }
  catch (error) { grant = { reason: String(error.message) }; }
  recordGrantCheck(c, ctx, decl, grant);
  return grant;
}

function ownRuntime(c, decl, repo) {
  if (decl.target.projectId === 'aiworks' || c.selfHosted(decl.target.repository)) return true;
  const common = (path) => {
    const out = git.exec(c.cmd.git, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: path });
    return out.ok ? resolve(out.stdout).toLowerCase() : null;
  };
  const own = common(SOURCE), target = common(repo.path);
  return !target || Boolean(own && own === target);
}

function taskEvidence(c, campaign, task, spec) {
  const ops = c.store.all('SELECT * FROM operations WHERE campaign_id = ? AND task_id = ? ORDER BY created_at', campaign.id, task.task_id);
  const checked = ops.filter((op) => op.kind === 'verify' && op.target_sha === task.verified_sha &&
    op.state === 'finished' && op.outcome?.class === 'result' && op.outcome.value?.verdict === 'accepted').at(-1);
  const implementSessions = ops.filter((op) => op.kind === 'implement').map((op) => op.session_id).filter(Boolean);
  const good = passedCheck(task, spec.acceptance) && !task.blocked && !pendingChanges(c.store, campaign.id, task.task_id, task.verified_sha) &&
    !awaitingAcceptance(c.store, campaign, task);
  return { taskState: task.state, verdict: good ? task.verification?.verdict : null, targetSha: checked?.target_sha,
    verifySession: checked?.session_id, implementSessions };
}

/** All production readers are positive evidence from the store, fresh base and
 * actual project preflight. No rehearsal reader is used by the supervisor. */
function evaluate(c, ctx, row, grant, repo, wayBack) {
  const campaign = c.store.campaign(ctx.id), decl = campaign.declaration;
  const candidate = { project: row.project, destinationId: row.destination, taskId: row.task_id, verifiedSha: row.verified_sha };
  const merged = mergedEventReader(c.store, ctx.id)(candidate);
  const outside = Boolean(merged?.reviewDigest);
  const task = c.store.task(ctx.id, row.task_id);
  const spec = specsOf(c.store, ctx.id, decl).get(row.task_id);
  if (!outside && (!task || !spec)) return { eligible: false, failed: [{ reason: 'The assigned task is no longer present' }] };
  const problem = merged?.external && externalProblem(c, decl, grant, merged, row.destination, wayBack?.live);
  const verification = outside ? { taskState: 'done', verdict: problem ? null : 'accepted', targetSha: merged.sha,
    verifySession: merged.verifier, implementSessions: [merged.implementer], reportDigest: merged.reportDigest } : taskEvidence(c, campaign, task, spec);
  const protectedChange = authorityProblem(c, decl, repo, grant.base, row.verified_sha);
  const current = ancestor(c, repo, merged?.mergeCommit, grant.base) && (outside || task.verified_sha === row.verified_sha);
  const from = wayBack?.live?.revision ?? merged?.from ?? ownBase(c, repo, merged, row.verified_sha) ?? task.base_sha;
  const diff = runGit(c, repo, ['diff', '--name-status', '-z', '--no-renames', from, row.verified_sha]);
  let paths = null;
  if (diff.ok) {
    const fields = diff.stdout.split('\0');
    if (fields.at(-1) === '') fields.pop();
    if (fields.length % 2 === 0 && fields.every((field, i) => i % 2 ? Boolean(field) : /^[ACDMRTUX]$/.test(field))) {
      paths = fields.filter((_, i) => i % 2);
    }
  }
  const destState = destinationState(c.store, row.project, row.destination);
  const covered = (dep) => {
    const t = c.store.task(ctx.id, dep), s = specsOf(c.store, ctx.id, decl).get(dep);
    if (!t || !s || t.state !== 'done' || !passedCheck(t, s.acceptance)) return false;
    if (s.deliverable !== 'commit') return true;
    // A verified successor releases its included dependencies in one artifact.
    return Boolean(mergedEventReader(c.store, ctx.id)({ taskId: dep, verifiedSha: t.verified_sha })) && ancestor(c, repo, t.verified_sha, row.verified_sha);
  };
  // A release needs a gate that ran every test file: a verification that counted cached files (test-cache.mjs) is not one.
  const gatePassed = outside ? !problem : task.verification?.gate?.exit === '0' && !gateFailure(task.verification.gate) && !task.verification.gate.cached && passedCheck(task, spec.acceptance);
  const result = evaluateEligibility(candidate, {
    switches: () => releaseSwitches({ dataDir: c.dataDir, config: c.config, store: c.store, project: row.project, destination: row.destination, grant }),
    grant: () => grant.reason ? null : grant.loaded,
    authority: () => ({ decisionAccepted: true, registryPointsHere: Boolean(grant.pointer && !grant.reason) }), // accepted AW-010 in this reviewed runtime
    mergeGate: () => ({ repository: decl.target.repository, merges: c.config.merges }),
    verification: () => verification,
    merged: () => merged,
    current: () => ({ baseHead: grant.base, mergeCommitOnBase: current }),
    diff: () => paths,
    checks: () => ({ sha: row.verified_sha, required: [{ name: 'independent verifier project gate', conclusion: gatePassed ? 'success' : 'unknown' }],
      preflight: wayBack?.knownGood === true && wayBack?.rollback === true }),
    wayBack: () => wayBack ?? { knownGood: false, rollback: false },
    dependencies: () => outside ? { independent: true } : ({ independent: spec.dependsOn.length === 0, tasks: spec.dependsOn.map((id) => ({ taskId: id, released: covered(id) })) }),
    destinationState: () => ({ lockHeld: !destState.free && destState.releaseId !== row.id,
      unknownRelease: !destState.free && destState.releaseId !== row.id && ['unknown', 'rollback-failed'].includes(destState.state) }),
    ownerReserved: () => ({ reported: Boolean(protectedChange || (!outside && (task.blocked || task.result?.result !== 'resolved'))) }),
    role: releaseRoleReader({ store: credentialStoreFrom(c.config.release?.credentialStore ?? { kind: 'windows' }),
      refFor: () => grant.record?.destinations.find((d) => d.id === row.destination)?.credential?.ref }),
  }, { now: c.now() });
  const extra = problem || (!['registered', 'finished'].includes(campaign.control) ? 'The campaign is paused or cancelled'
    : maintenance(c) ? 'Runtime maintenance is draining releases'
      : c.unmergedRevision() ? 'Release requires the trusted merged runtime'
        : grant.reason ?? protectedChange ?? (wayBack?.live && !ancestor(c, repo, wayBack.live.revision, merged?.mergeCommit)
          ? 'The live revision is not an ancestor of this release; an older or divergent artifact will not be deployed' : null));
  if (extra) { result.eligible = false; result.failed.unshift({ check: 'authority', reason: extra }); }
  return result;
}

function forwardGate(c, ctx, row, repo, grant, live) {
  const campaign = c.store.campaign(ctx.id);
  if (!['registered', 'finished'].includes(campaign.control) || maintenance(c)) return 'Admissions are paused';
  if (c.unmergedRevision()) return 'Release requires the trusted merged runtime';
  if (grant.reason || grant.digest !== row.grant_digest || grant.record?.version !== row.grant_version) return grant.reason ?? 'Release authority changed; this release remains bound to its original grant';
  const task = c.store.task(ctx.id, row.task_id);
  const newest = newestMerge(c, row.project, repo, grant.base);
  if (newest && (newest.campaign_id !== row.campaign_id || newest.detail.sha !== row.verified_sha)) return 'A newer verified merge is waiting to be released';
  const event = mergedEventReader(c.store, ctx.id)({ taskId: row.task_id, verifiedSha: row.verified_sha });
  if (event?.external) {
    const problem = externalProblem(c, campaign.declaration, grant, event, row.destination, live);
    if (problem) return problem;
  }
  if (!ancestor(c, repo, event?.mergeCommit, grant.base) || (!event.reviewDigest && (task?.verified_sha !== row.verified_sha || task.state !== 'done' || task.blocked ||
      pendingChanges(c.store, ctx.id, row.task_id, row.verified_sha) || awaitingAcceptance(c.store, campaign, task)))) return 'The exact merged and accepted candidate is no longer current';
  return authorityProblem(c, campaign.declaration, repo, grant.base, row.verified_sha) ??
    releaseGate({ config: c.config, dataDir: c.dataDir, store: c.store, project: row.project, destination: row.destination, grant });
}

async function drive(c, ctx, initial, repo) {
  let row = release(c.store, initial.id);
  const decl = c.store.campaign(ctx.id).declaration;
  if (!c.fenced(ctx, () => releaseCommandsStopped({ dataDir: c.dataDir, release: row }))) throw new Error('Prior release process ownership is unresolved');
  c.fenced(ctx, () => c.store.run('INSERT OR REPLACE INTO release_activity VALUES (?, ?, ?, ?, ?)', row.id, ctx.id, c.instanceId, ctx.generation, c.now()));
  try {
    const fresh = () => checkedGrant(c, ctx, decl, repo);
    let grant = await fresh();
    const newest = newestMerge(c, row.project, repo, grant.base);
    // A release made outside the supervisor can only retire work, never authorize it or count as acceptance.
    const deployed = c.config.release?.deployedRevisions?.[row.project]?.[row.destination];
    const merged = newest?.detail.mergeCommit;
    const superseded = row.state === 'eligible' && !row.history.length && !grant.reason &&
      newest?.campaign_id === row.campaign_id && newest.detail.sha === row.verified_sha &&
      typeof deployed === 'string' && /^[0-9a-f]{40}$/.test(deployed) && deployed !== merged &&
      ancestor(c, repo, merged, deployed) && ancestor(c, repo, deployed, grant.base);
    if (superseded || (newest && (newest.campaign_id !== row.campaign_id || newest.detail.sha !== row.verified_sha))) {
      const record = readJsonIfExists(join(c.dataDir, 'releases', row.id, 'deploy.json'));
      if ((!record && row.history.length === 0) || record?.deploy === 'not-started') {
        c.fenced(ctx, () => {
          const reason = superseded ? 'Superseded by a recorded later deployment' : 'Superseded by a newer verified merge before deployment started';
          c.store.run("UPDATE releases SET state='refused', reason=?, updated_at=? WHERE id=?", reason, c.now(), row.id);
          c.store.run('DELETE FROM release_locks WHERE release_id=?', row.id);
          c.store.journal(ctx.id, 'release-superseded', { release: row.id, by: superseded ? deployed : newest.detail.sha }, c.now());
        });
        return;
      }
    }
    if (['eligible', 'locked'].includes(row.state) && row.history.length === 0 && !grant.reason && grant.record?.version > row.grant_version &&
        grant.record.destinations.some((d) => d.id === row.destination && d.kind === 'deploy')) {
      const record = readJsonIfExists(join(c.dataDir, 'releases', row.id, 'deploy.json'));
      if (!record || record.deploy === 'not-started') c.fenced(ctx, () => {
        const previous = { version: row.grant_version, digest: row.grant_digest };
        const updated = { ...row, grant_version: grant.record.version, grant_digest: grant.digest };
        // Snapshot first. If interrupted before the DB update, the same valid
        // higher grant repeats this preparation; no forward intent exists.
        pinGrant(c.dataDir, updated, grant.loaded);
        c.store.run("UPDATE releases SET state='eligible', grant_version=?, grant_digest=?, eligibility=NULL, reason=NULL, updated_at=? WHERE id=?",
          updated.grant_version, updated.grant_digest, c.now(), row.id);
        c.store.run('DELETE FROM release_locks WHERE release_id=?', row.id);
        c.store.journal(ctx.id, 'release-grant-renewed', { release: row.id, previous, version: updated.grant_version, digest: updated.grant_digest }, c.now());
        row = release(c.store, row.id);
      });
    }
    if (row.history.length && row.history.every((entry) => entry.step === 'deploy' && entry.outcome === 'not-done') &&
        !grant.reason && grant.record?.version > row.grant_version && grant.record.destinations.some((d) => d.id === row.destination && d.kind === 'deploy') &&
        readJsonIfExists(join(c.dataDir, 'releases', row.id, 'deploy.json'))?.deploy === 'not-started') {
      c.fenced(ctx, () => {
        c.store.run("UPDATE releases SET state='refused', reason=?, updated_at=? WHERE id=?", 'No deployment occurred; a renewed grant authorizes a new attempt', c.now(), row.id);
        c.store.run('DELETE FROM release_locks WHERE release_id=?', row.id);
        const replacement = createRelease(c.store, { project: row.project, destination: row.destination, campaignId: ctx.id,
          taskId: row.task_id, verifiedSha: row.verified_sha, grantVersion: grant.record.version, grantDigest: grant.digest,
          steps: ['deploy', 'check'], lease: leaseOf(c, ctx), now: c.now() });
        pinGrant(c.dataDir, replacement, grant.loaded);
        c.store.journal(ctx.id, 'release-replanned', { previous: row.id, replacement: replacement.id, grantVersion: grant.record.version }, c.now());
      });
      return;
    }
    if (row.state === 'eligible' && grant.digest === row.grant_digest && !grant.reason) c.fenced(ctx, () => pinGrant(c.dataDir, row, grant.loaded));
    const original = pinnedGrant(c.dataDir, row);
    const destination = original.destinations.find((d) => d.id === row.destination);
    if (destination?.kind !== 'deploy') throw new Error('Only post-merge project deployment is connected to this continuation');
    const adapter = deployAdapter({ destination, repo: repo.path, config: c.config, dataDir: c.dataDir, store: c.store, clock: () => c.now(),
      mutate: (fn) => c.fenced(ctx, fn),
      beforeDeploy: async (live) => {
        grant = await fresh();
        return forwardGate(c, ctx, release(c.store, row.id), repo, grant, live);
      },
      runCommand: (args) => c.fenced(ctx, () => runReleaseCommand({ ...args, mutate: (fn) => c.fenced(ctx, fn) })) });
    const options = { lease: leaseOf(c, ctx), now: () => c.now() };
    if (row.state === 'eligible') {
      const gate = forwardGate(c, ctx, row, repo, grant);
      if (gate) { waiting(c, ctx, c.store.task(ctx.id, row.task_id), row.destination, gate); return; }
      const proof = await adapter.preflight({ ...row, step_key: row.id + '.preflight' });
      grant = await fresh();
      if (!grant.reason) expectRelease(c, ctx, grant, row, repo);
      const result = evaluate(c, ctx, row, grant, repo, proof);
      c.fenced(ctx, () => c.store.run('UPDATE releases SET eligibility = ?, reason = ?, updated_at = ? WHERE id = ?',
        result, result.failed[0]?.reason ?? null, c.now(), row.id));
      if (!result.eligible) { waiting(c, ctx, c.store.task(ctx.id, row.task_id), row.destination, result.failed[0].reason, result); return; }
      const lock = acquireLock(c.store, row.id, { ...options, now: c.now(), recheck: () => evaluate(c, ctx, row, grant, repo, proof) });
      if (!lock.locked) return;
      row = lock.release;
    }
    row = await reconcile(c.store, adapter, row.id, options);
    if (TERMINAL.includes(row.state) || row.state === 'unknown' || row.state === 'rollback-failed') { recordCoverage(c, ctx, row); return; }
    for (let n = 0; n < 3 && nextStep(row); n++) {
      grant = await fresh();
      const previous = row.step_key;
      row = await runStep(c.store, adapter, row.id, { ...options, gate: (r) => forwardGate(c, ctx, r, repo, grant) });
      if (row.step_key === previous || TERMINAL.includes(row.state) || row.state === 'unknown') break;
    }
    recordCoverage(c, ctx, row);
  } finally {
    c.fenced(ctx, () => {
      if (releaseCommandsStopped({ dataDir: c.dataDir, release: row })) c.store.run('DELETE FROM release_activity WHERE release_id = ?', row.id);
    });
  }
}

// ---- Publishing by the project's own instructions (AW-018; release/instructions.mjs). A project without a registered
// standing grant is published by the instructions it documents at the merged revision. Same lane, lock, intent records
// and reconciliation as a grant release; the release row has no grant version and destination INSTRUCTIONS_DESTINATION.

const byInstructions = (row) => row.destination === INSTRUCTIONS_DESTINATION && row.grant_version === null;
/** The instructions stand in for a grant that is never newer than an owner narrowing: Review only stays until lifted. */
const INSTRUCTIONS_GRANT = Object.freeze({ record: { version: 0, grantedAt: new Date(0).toISOString(), destinations: [{ id: INSTRUCTIONS_DESTINATION }] } });
const instructionsSwitch = (c, project) => releaseGate({ config: c.config, dataDir: c.dataDir, store: c.store, project,
  destination: INSTRUCTIONS_DESTINATION, grant: INSTRUCTIONS_GRANT });
const treeOf = (c, repo, commit) => {
  const out = runGit(c, repo, ['rev-parse', '--verify', '-q', `${commit}^{tree}`]);
  return out.ok && /^[0-9a-f]{40}$/.test(out.stdout) ? out.stdout : null;
};

/** Why the exact merged and checked result may not be published now, or null. Asked before the lock and the first effect. */
function publishGate(c, ctx, row, repo) {
  const campaign = c.store.campaign(ctx.id);
  if (!['registered', 'finished'].includes(campaign.control) || maintenance(c)) return 'Admissions are paused';
  if (c.unmergedRevision()) return 'Release requires the trusted merged runtime';
  if (projectReleasePointer(c, campaign.declaration)) return 'The project registry now governs this release';
  const task = c.store.task(ctx.id, row.task_id), spec = specsOf(c.store, ctx.id, campaign.declaration).get(row.task_id);
  const evidence = task && spec ? taskEvidence(c, campaign, task, spec) : null;
  if (!evidence || evidence.verdict !== 'accepted' || evidence.targetSha !== row.verified_sha || task.state !== 'done' || task.verified_sha !== row.verified_sha ||
      task.verification?.gate?.exit !== '0' || gateFailure(task.verification.gate) || task.verification.gate.cached) return 'The exact merged and checked result is no longer current';
  if (!ancestor(c, repo, row.verified_sha, row.merge_commit)) return 'The exact merged and checked result is no longer current';
  return instructionsSwitch(c, row.project);
}

/** Record a publication's outcome once per state, and a follow-up item for anything but a passed publication. */
function settlePublication(c, ctx, row) {
  if (![...TERMINAL, 'unknown', 'rollback-failed'].includes(row.state)) return;
  c.fenced(ctx, () => {
    if (c.store.get("SELECT 1 FROM journal WHERE kind='publish-finished' AND json_extract(detail, '$.release')=? AND json_extract(detail, '$.state')=?", row.id, row.state)) return;
    const record = publishRecord(c.dataDir, row);
    const detail = { release: row.id, task: row.task_id, sha: row.verified_sha, revision: record?.revision ?? row.merge_commit ?? null,
      source: record?.source ?? null, state: row.state, published: record?.publish ?? 'not-started', liveRevision: record?.liveRevision ?? null,
      check: record?.check ?? null, rollback: record?.rollback ?? 'not-started' };
    if (row.state !== 'accepted') {
      const what = row.state === 'rolled-back' ? 'its check failed and the project\'s own steps rolled it back'
        : row.state === 'rollback-failed' ? 'its check failed and the project\'s own steps did not roll it back'
          : row.state === 'unknown' ? 'whether it was published is not known, and AIWorks does not run the publishing steps again'
            : 'it was not published';
      const item = followUp(c.store, { campaignId: ctx.id, taskId: row.task_id, key: `publish-${row.verified_sha.slice(0, 12)}`, verifiedSha: row.verified_sha, now: c.now(),
        title: `Publishing of ${row.task_id} did not finish`.slice(0, 256),
        body: `AIWorks followed the project's publishing steps for the merged result \`${detail.revision}\`: ${what}. Look at what is live and plan the next step.`,
        fallback: `AIWorks followed the project's publishing steps for a merged result: ${what}.` });
      detail.item = item.number;
    }
    c.store.journal(ctx.id, 'publish-finished', detail, c.now());
  });
}

async function driveInstructions(c, ctx, initial, repo) {
  let row = release(c.store, initial.id);
  if (!c.fenced(ctx, () => releaseCommandsStopped({ dataDir: c.dataDir, release: row }))) throw new Error('Prior release process ownership is unresolved');
  c.fenced(ctx, () => c.store.run('INSERT OR REPLACE INTO release_activity VALUES (?, ?, ?, ?, ?)', row.id, ctx.id, c.instanceId, ctx.generation, c.now()));
  try {
    const target = c.store.campaign(ctx.id).declaration.target;
    const base = (await c.fetchBase(repo.path, target.baseBranch, target.repository)).sha;
    const newest = base ? newestMerge(c, row.project, repo, base) : null;
    if (['eligible', 'locked'].includes(row.state) && row.history.length === 0 && newest &&
        (newest.campaign_id !== row.campaign_id || newest.detail.sha !== row.verified_sha)) {
      c.fenced(ctx, () => {
        c.store.run("UPDATE releases SET state='refused', reason=?, updated_at=? WHERE id=?", 'Superseded by a newer merged result before publishing started', c.now(), row.id);
        c.store.run('DELETE FROM release_locks WHERE release_id=?', row.id);
        c.store.journal(ctx.id, 'release-superseded', { release: row.id, by: newest.detail.sha }, c.now());
      });
      return;
    }
    pinnedInstructions(c.dataDir, row);
    const adapter = instructionsAdapter({ repo: repo.path, git: c.cmd.git, config: c.config, dataDir: c.dataDir, store: c.store, clock: () => c.now(),
      mutate: (fn) => c.fenced(ctx, fn), beforePublish: async () => publishGate(c, ctx, release(c.store, row.id), repo),
      runCommand: (args) => c.fenced(ctx, () => runReleaseCommand({ ...args, mutate: (fn) => c.fenced(ctx, fn) })) });
    const options = { lease: leaseOf(c, ctx), now: () => c.now() };
    if (row.state === 'eligible') {
      const gate = publishGate(c, ctx, row, repo);
      if (gate) { waiting(c, ctx, c.store.task(ctx.id, row.task_id), row.destination, gate); return; }
      const lock = acquireLock(c.store, row.id, { ...options, now: c.now(), recheck: () => {
        const reason = publishGate(c, ctx, row, repo);
        return reason ? { eligible: false, failed: [{ reason }] } : { eligible: true, failed: [], inputs: {} };
      } });
      if (!lock.locked) return;
      row = lock.release;
    }
    row = await reconcile(c.store, adapter, row.id, options);
    for (let n = 0; n < 3 && !TERMINAL.includes(row.state) && row.state !== 'unknown' && nextStep(row); n++) {
      const previous = row.step_key;
      row = await runStep(c.store, adapter, row.id, { ...options, gate: (r) => publishGate(c, ctx, r, repo) });
      if (row.step_key === previous) break;
    }
    settlePublication(c, ctx, row);
  } finally {
    c.fenced(ctx, () => {
      if (releaseCommandsStopped({ dataDir: c.dataDir, release: row })) c.store.run('DELETE FROM release_activity WHERE release_id = ?', row.id);
    });
  }
}

/** Why the newest merged result of a project is not published: recorded once while the project's reason stays the same. */
function publishSkipped(c, ctx, project, task, mergeCommit, reason, { followUpItem = false } = {}) {
  c.fenced(ctx, () => {
    const last = c.store.get("SELECT detail FROM journal WHERE kind='publish-skipped' AND json_extract(detail, '$.project')=? ORDER BY seq DESC LIMIT 1", project)?.detail;
    if (last?.reason === reason && (!followUpItem || last.mergeCommit === mergeCommit)) return;
    const detail = { project, task: task.task_id, sha: task.verified_sha, mergeCommit, reason };
    if (followUpItem) {
      detail.item = followUp(c.store, { campaignId: ctx.id, taskId: task.task_id, key: `publish-${task.verified_sha.slice(0, 12)}`, verifiedSha: task.verified_sha, now: c.now(),
        title: `Publish ${task.task_id} by hand`.slice(0, 256), body: `AIWorks did not publish the merged result \`${mergeCommit}\`: ${reason}.`,
        fallback: 'AIWorks did not publish a merged result; the reason is kept in its records.' }).number;
    }
    c.store.journal(ctx.id, 'publish-skipped', detail, c.now());
  });
}

/**
 * The newest merged result of a project without a standing grant: follow its own publication instructions. Returns the
 * release to launch, or null. A project without instructions is skipped with the reason, recorded once.
 */
async function publishCandidate(c, ctx, campaign, repo) {
  const decl = campaign.declaration, project = decl.target.projectId;
  const fetched = await c.fetchBase(repo.path, decl.target.baseBranch, decl.target.repository);
  if (!fetched.ok) return null;
  const newest = newestMerge(c, project, repo, fetched.sha);
  if (newest?.campaign_id !== campaign.id || newest.detail.local || newest.detail.external) return null;
  const task = c.store.task(campaign.id, newest.detail.task), mergeCommit = newest.detail.mergeCommit;
  const spec = specsOf(c.store, campaign.id, decl).get(newest.detail.task);
  if (!task || !spec || spec.deliverable !== 'commit' || task.state !== 'done' || task.verified_sha !== newest.detail.sha || !/^[0-9a-f]{40}$/.test(mergeCommit ?? '')) return null;
  if (c.store.get('SELECT id FROM releases WHERE project = ? AND destination = ? AND verified_sha = ? LIMIT 1', project, INSTRUCTIONS_DESTINATION, task.verified_sha)) return null;
  c.publishSeen ??= new Set();
  const seen = `${project}:${mergeCommit}`;
  if (c.publishSeen.has(seen)) return null;
  const skip = (reason, options) => { publishSkipped(c, ctx, project, task, mergeCommit, reason, options); c.publishSeen.add(seen); return null; };
  const instructions = findInstructions(treeReader({ git: c.cmd.git, repoPath: repo.path, revision: mergeCommit }));
  if (!instructions.found) return skip(instructions.reason);
  const gate = publishGate(c, ctx, { task_id: task.task_id, project, verified_sha: task.verified_sha, merge_commit: mergeCommit }, repo);
  if (gate) { waiting(c, ctx, task, INSTRUCTIONS_DESTINATION, gate); return null; }
  const mergedTree = treeOf(c, repo, mergeCommit), checkedTree = treeOf(c, repo, task.verified_sha);
  if (!mergedTree || mergedTree !== checkedTree) return skip('The merged code is not exactly the checked code', { followUpItem: true });
  // The instructions are the grant: a result that changes its own publishing steps is never published by itself.
  let before = null;
  try { before = /^[0-9a-f]{40}$/.test(task.base_sha ?? '') ? findInstructions(treeReader({ git: c.cmd.git, repoPath: repo.path, revision: task.base_sha })) : null; } catch { before = null; }
  if (!before?.found || before.digest !== instructions.digest) return skip('This result changes the publishing steps themselves', { followUpItem: true });
  if (!destinationState(c.store, project, INSTRUCTIONS_DESTINATION).free) {
    waiting(c, ctx, task, INSTRUCTIONS_DESTINATION, 'An earlier publication of this project is not settled'); return null;
  }
  return c.fenced(ctx, () => {
    if (c.store.get('SELECT id FROM releases WHERE project = ? AND destination = ? AND verified_sha = ? LIMIT 1', project, INSTRUCTIONS_DESTINATION, task.verified_sha)) return null;
    const row = createRelease(c.store, { project, destination: INSTRUCTIONS_DESTINATION, campaignId: campaign.id, taskId: task.task_id,
      verifiedSha: task.verified_sha, steps: ['deploy', 'check'], lease: leaseOf(c, ctx), now: c.now() });
    pinInstructions(c.dataDir, row, { ...instructions, revision: mergeCommit });
    c.store.run('UPDATE releases SET merge_commit = ? WHERE id = ?', mergeCommit, row.id);
    c.store.journal(campaign.id, 'publish-planned', { release: row.id, task: task.task_id, sha: task.verified_sha, mergeCommit, source: instructions.source }, c.now());
    return release(c.store, row.id);
  });
}

function launch(c, ctx, row, repo) {
  // One nonblocking command lane. The main loop keeps serving other campaigns;
  // this lease stays alive even during a long health window or graceful shutdown.
  const timer = setInterval(() => {
    try { c.fenced(ctx, () => null); } catch { clearInterval(timer); }
  }, Math.max(50, Math.min(5000, Math.floor(c.config.leaseMs / 3))));
  const promise = Promise.resolve().then(() => (byInstructions(row) ? driveInstructions : drive)(c, ctx, row, repo)).catch((error) => {
    c.log(`release continuation: ${error.message}`);
    try { waiting(c, ctx, c.store.task(ctx.id, row.task_id), row.destination, String(error.message).slice(0, 400)); } catch { /* fenced */ }
  }).finally(() => { clearInterval(timer); c.releaseJob = null; });
  c.releaseJob = { promise, campaignId: ctx.id };
}

/** Called every tick, including after a campaign has finished implementation. */
/**
 * The release pass visits every registered and finished campaign. Without a shared read each of them fetched its base
 * from the network for itself, so with hundreds of finished campaigns one pass took up to an hour and held the whole
 * tick (the coordinator, leases, every campaign step) behind it (2026-11-13). The pass now shares one fetch per checkout
 * and base, as the campaign passes do (Controller.fetchBase), its grant reads included; the release job reads the grant
 * afresh before it deploys.
 */
export async function releasePass(c) {
  const own = !c.baseFetches;
  if (own) c.baseFetches = new Map();
  try { return await releaseSteps(c); } finally { if (own) c.baseFetches = null; }
}

async function releaseSteps(c) {
  if (c.releaseJob || c.unmergedRevision()) return;
  c.releaseNextAt ??= new Map();
  for (const activity of c.store.all('SELECT * FROM release_activity')) {
    const row = release(c.store, activity.release_id);
    if (!row || ![...TERMINAL, 'rollback-failed'].includes(row.state)) continue;
    const ctx = context(c, activity.campaign_id);
    if (ctx) c.fenced(ctx, () => {
      if (byInstructions(row)) settlePublication(c, ctx, row);
      else recordCoverage(c, ctx, row);
      if (releaseCommandsStopped({ dataDir: c.dataDir, release: row })) c.store.run('DELETE FROM release_activity WHERE release_id = ?', row.id);
    });
  }
  // Recovery takes priority, even with new releases switched off or cancelled.
  const existing = c.store.all("SELECT * FROM releases WHERE state NOT IN ('accepted', 'rolled-back', 'refused', 'rollback-failed') ORDER BY created_at");
  for (const row of existing) {
    const key = row.id;
    if ((c.releaseNextAt.get(key) ?? 0) > c.now()) continue;
    c.releaseNextAt.set(key, c.now() + POLL_MS);
    const campaign = c.store.campaign(row.campaign_id);
    if (!campaign) continue;
    const ctx = context(c, campaign.id);
    if (!ctx) continue;
    const repo = c.repo(campaign.declaration);
    if (ownRuntime(c, campaign.declaration, repo)) continue;
    launch(c, ctx, row, repo); return;
  }
  if (c.config.release?.enabled !== true || maintenance(c)) return;
  // At most one campaign per project can release: the one that owns its newest merge, the one thing either path below
  // releases. Visiting every campaign took each one's lease and read its grant first, which cost a pass minutes with a
  // long history (work item 82). The pass now groups campaigns by project, finds the owner of the newest merge once from
  // the base the pass shares, and takes a lease and reads a grant for that campaign only. A project without such an
  // owner still has its grant read once through one of its campaigns, so a grant given before the first merge is
  // recorded and the test cache offers it no cached gate (work item 84). Releases already planned are driven by the
  // recovery loop above, keyed by release, whichever campaign the pass picks here.
  const merging = new Set(c.store.all("SELECT DISTINCT campaign_id FROM journal WHERE kind IN ('merged','release-merge-confirmed')").map((row) => row.campaign_id));
  const projects = new Map();
  for (const campaign of c.store.all("SELECT * FROM campaigns WHERE control IN ('registered', 'finished') ORDER BY created_at DESC")) {
    const target = campaign.declaration?.target;
    if (!target?.repository || target.projectId === 'aiworks' || c.selfHosted(target.repository)) continue;
    const key = [target?.repository, target?.projectId, target?.baseBranch].join('\0');
    if (!projects.has(key)) projects.set(key, []);
    projects.get(key).push(campaign);
  }
  for (const [key, campaigns] of projects) {
    const poll = 'project:' + key;
    if ((c.releaseNextAt.get(poll) ?? 0) > c.now()) continue;
    c.releaseNextAt.set(poll, c.now() + POLL_MS);
    const choice = await releaseCandidate(c, campaigns, merging);
    if (!choice) continue;
    const ctx = context(c, choice.campaign.id);
    if (!ctx) continue;
    if (choice.error) {
      recordGrantCheck(c, ctx, choice.campaign.declaration, { reason: choice.error });
      continue;
    }
    if (!choice.merging) {
      // Only the grant is recorded: a campaign without a merge has nothing to release.
      try {
        await checkedGrant(c, ctx, choice.campaign.declaration, choice.repo, { fresh: false });
      }
      catch (error) { c.log(`release grant of ${choice.campaign.declaration.target.projectId ?? choice.campaign.id}: ${error.message}`); }
      continue;
    }
    if (await releaseCampaign(c, ctx, choice.campaign)) return;
  }
}

/**
 * Picks, before any lease is taken, the one campaign of a project the pass visits: the owner of the project's newest
 * merge on the shared base when it is among them, otherwise the newest campaign with a merge, otherwise the newest one.
 * A campaign without a merge is visited only to record a registered grant. A failed read leaves the merging campaign
 * to be visited, so its failure is recorded where it was before.
 */
async function releaseCandidate(c, campaigns, merging) {
  const lead = campaigns.find((campaign) => merging.has(campaign.id)) ?? campaigns[0];
  const decl = lead.declaration;
  let repo = null, pointer = null, chosen = lead;
  try {
    repo = c.repo(decl);
    // Never AIWorks's own live runtime or repository, by a grant or by instructions.
    if (ownRuntime(c, decl, repo)) return null;
    pointer = projectReleasePointer(c, decl);
    const external = pointer && externalDestination(c, decl.target);
    if (merging.has(lead.id) || external) {
      const fetched = await c.fetchBase(repo.path, decl.target.baseBranch, decl.target.repository);
      const newest = fetched.sha ? newestMerge(c, decl.target.projectId, repo, fetched.sha) : null;
      chosen = campaigns.find((campaign) => campaign.id === newest?.campaign_id) ?? lead;
      if (external && fetched.sha && newest?.detail.mergeCommit !== fetched.sha &&
          c.config.release.deployedRevisions?.[decl.target.projectId]?.[external] !== fetched.sha) {
        const tip = tipParents(c, repo, fetched.sha);
        const known = tip && outsideTask(c.store, decl.target.projectId, tip.head);
        chosen = campaigns.find((campaign) => campaign.id === known?.campaign_id) ?? chosen;
      }
    }
  } catch (error) {
    logGrantError(c, decl?.target?.projectId ?? lead.id, error.message);
    return { campaign: lead, error: String(error.message) };
  }
  grantErrors.get(c)?.delete(decl?.target?.projectId ?? lead.id);
  if (merging.has(chosen.id) || (pointer && externalDestination(c, chosen.declaration.target))) return { campaign: chosen, merging: true };
  return pointer ? { campaign: chosen, merging: false, repo } : null;
}

/** One campaign's release step. Returns true when it launched a release job. */
async function releaseCampaign(c, ctx, campaign) {
  try {
    const decl = campaign.declaration;
    const pointer = projectReleasePointer(c, decl);
    const repo = c.repo(decl);
    // Never AIWorks's own live runtime or repository, by a grant or by instructions.
    if (ownRuntime(c, decl, repo)) return false;
    if (!pointer) {
      const row = await publishCandidate(c, ctx, campaign, repo);
      if (row) { launch(c, ctx, row, repo); return true; }
      return false;
    }
    const grant = await checkedGrant(c, ctx, decl, repo, { fresh: false });
    if (grant.reason) { waiting(c, ctx, null, null, grant.reason); return false; }
    let newest = newestMerge(c, decl.target.projectId, repo, grant.base);
    const external = externalDestination(c, decl.target);
    if (external && newest?.detail.mergeCommit !== grant.base && grant.record.destinations.some((d) => d.id === external && d.kind === 'deploy')) {
      if (c.config.release.deployedRevisions?.[decl.target.projectId]?.[external] === grant.base) return false;
      await confirmExternal(c, ctx, decl, repo, grant, external);
      newest = newestMerge(c, decl.target.projectId, repo, grant.base);
      if (newest?.detail.mergeCommit !== grant.base) return false;
    }
    if (newest?.campaign_id !== campaign.id) return false;
    const event = newest.detail;
    const task = c.store.task(campaign.id, event.task);
    if (!event.reviewDigest && (task?.state !== 'done' || task.verified_sha !== event.sha)) return false;
    const resultRef = { task_id: event.task, verified_sha: event.sha };
    expectRelease(c, ctx, grant, resultRef, repo);
    for (const destination of grant.record.destinations) {
      if (event.external && destination.id !== event.destination) continue;
      if (destination.kind !== 'deploy') {
        waiting(c, ctx, null, destination.id, 'Automatic continuation supports deploy after the merge gate; this destination kind is not connected'); continue;
      }
      {
        const candidate = { project: decl.target.projectId, destination: destination.id, ...resultRef };
        const recorded = mergedEventReader(c.store, campaign.id)({ taskId: event.task, verifiedSha: event.sha });
        if (!recorded || recorded.mergeCommit !== event.mergeCommit || !ancestor(c, repo, event.mergeCommit, grant.base)) continue;
        if (c.store.get('SELECT id FROM releases WHERE project = ? AND destination = ? AND verified_sha = ? LIMIT 1', candidate.project, candidate.destination, candidate.verified_sha)) continue;
        const result = evaluate(c, ctx, candidate, grant, repo, null);
        const gatePassed = result.inputs?.evidence?.checks?.required?.every((check) => check.conclusion === 'success') === true;
        const failure = result.failed.find((item) => item.check !== 'E9' && !(item.check === 'E8' && gatePassed));
        if (failure) { waiting(c, ctx, resultRef, destination.id, failure.reason, result); continue; }
        const row = c.fenced(ctx, () => {
          if (c.store.get('SELECT id FROM releases WHERE project = ? AND destination = ? AND verified_sha = ? LIMIT 1', candidate.project, candidate.destination, candidate.verified_sha)) return null;
          return createRelease(c.store, { project: candidate.project, destination: destination.id, campaignId: campaign.id, taskId: event.task,
            verifiedSha: event.sha, grantVersion: grant.record.version, grantDigest: grant.digest,
            steps: ['deploy', 'check'], lease: leaseOf(c, ctx), now: c.now() });
        });
        if (!row) continue;
        c.fenced(ctx, () => pinGrant(c.dataDir, row, grant.loaded));
        launch(c, ctx, row, repo); return true;
      }
    }
  } catch (error) { waiting(c, ctx, null, null, String(error.message).slice(0, 400)); }
  return false;
}

export async function drainReleases(c) {
  if (c.releaseJob) await c.releaseJob.promise;
}
