// Merge-gate refresh (opt-in, config.json `merges.refresh`, or a repository's own `merges.refreshByRepository` entry,
// merge.mjs repositorySettings): when the base moved past a verified pull request without
// touching any file the pull request changed, the supervisor gates the exact merge result itself instead of reopening
// the task for an AI repair round. Measured 2026-10-16/17: 19 of 23 `merge-base-moved` rounds shared no file with the
// base, and each round cost a fresh implementer, a fresh verifier and two full gates.
//
// The rule (merge.mjs, condition 3): a pull request merges only when the merge commit carries a tree that was checked.
// Without a refresh that tree is the verified head itself. With a refresh it is the clean merge of the verified head
// and the current base, built with `git merge-tree`, committed only locally (never pushed) and checked out in a detached
// worktree, where the configured gate command runs through the gate helper (gate.mjs) as a separate process. GitHub's
// merge of the unchanged pull request head into that same base writes that same tree; the local merge gate of the
// self-hosted repository (merge.mjs mergeLocal) writes a merge commit with exactly that tree itself. A shared file, a textual
// conflict, a failed or stuck gate, or a git failure falls back to the integration repair (merge.mjs repair). The
// journal records every step, so a restart continues the same refresh: `merge-refresh-started` (with the worktree and
// gate process), then `merge-refresh-passed` or `merge-refresh-failed`. A running gate keeps the command its start
// recorded; a pass counts only while the repository's refresh command is still that command, else a new refresh runs.
// A gate is never killed. Worktrees are left in place, like every supervisor worktree (adapters/git.mjs).
// In a repository with a required test host (AW-026, host-receipt.mjs) no local gate starts: the merge commit is asked of
// that host (a `check-service-requested` record the check-service caller sends as a bundle from the refresh worktree),
// and only its pass receipt bound to that exact commit and tree is `merge-refresh-passed`. A counted failure goes to the
// integration repair; no answer waits with no run, asked again after each answer that did not count, for at most
// HOST_WAIT_LIMIT_MS from the refresh's start, and then the step ends as not done with a follow-up (`next: 'not-done'`).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gitA from './adapters/git.mjs';
import { GATE_FILES, gateFailure, readGateRun } from './gate.mjs';
import { HOST_RECHECK_MS, HOST_WAIT_LIMIT_MS } from './host-wait.mjs';
import { REQUESTED, expectedReceipt, latestReceipt, nextRequest, receiptOutcome, requestsOf } from './host-receipt.mjs';
import { CACHE_ENV, recordGateResults } from './test-cache.mjs';

const GATE = fileURLToPath(new URL('./gate.mjs', import.meta.url));
const KINDS = ['merge-refresh-started', 'merge-refresh-passed', 'merge-refresh-failed'];
const DEFAULT_TIMEOUT_MINUTES = 120;
export const IDENTITY = ['-c', 'user.name=AIWorks Supervisor', '-c', 'user.email=supervisor@aiworks.invalid'];

/**
 * `merges.refresh` from config.json: `{ "command": ["npm", "ci", "&&", "npm", "run", "check"], "timeoutMinutes": 120 }`.
 * Absent: null (no refresh; every moved base is an integration repair, as before). Malformed: { problem }, naming `name`
 * (one `merges.refreshByRepository` entry is read the same way, merge.mjs mergeSettings).
 */
export function refreshSettings(value, name = 'merges.refresh') {
  if (value === undefined || value === null) return null;
  const problem = (text) => ({ problem: `${name} ${text}` });
  if (typeof value !== 'object' || Array.isArray(value)) return problem('must be an object');
  const { command, timeoutMinutes = DEFAULT_TIMEOUT_MINUTES } = value;
  if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === 'string' && part.trim())) {
    return problem('.command must list the gate command, for example ["npm", "ci", "&&", "npm", "run", "check"]');
  }
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes < 1) return problem('.timeoutMinutes must be a positive number of minutes');
  return { command: [...command], timeoutMs: timeoutMinutes * 60_000 };
}

/** The refresh records for one verified head against one base, oldest first. */
function records(store, campaignId, taskId, sha, base) {
  return store.all(`SELECT kind, at, detail FROM journal WHERE campaign_id = ? AND kind IN (${KINDS.map(() => '?').join(', ')})
    AND json_extract(detail, '$.task') = ? AND json_extract(detail, '$.sha') = ? AND json_extract(detail, '$.base') = ? ORDER BY seq`,
  campaignId, ...KINDS, taskId, sha, base);
}

export const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};
export const gatePid = (path) => {
  const file = join(path, GATE_FILES.pid);
  const pid = existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : NaN;
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
};

/** Starts the gate helper in `path` as a separate process; it returns at once. A supervisor gate runs every test file. */
export function startGate(path, command) {
  const started = gitA.exec([process.execPath], [GATE, 'start', ...command], { cwd: path, timeoutMs: 60_000, env: { [CACHE_ENV]: '' } });
  if (!started.ok) throw new Error(`gate start failed: ${started.stderr || started.stdout || `exit ${started.status}`}`.slice(0, 500));
}

/**
 * A clean detached checkout of `commit` in `path`, reusing one that is already there. `root` is the configured worktree
 * root: a `path` outside it, or reached through a link or junction, is refused before anything is created. The worktree is
 * created without blocking the event loop (aiworks#39), so the lease timer keeps renewing while a large checkout is written.
 */
export async function checkout(git, repoPath, path, commit, root) {
  gitA.assertManagedWorktree(root, path);
  if (existsSync(path)) {
    const head = gitA.exec(git, ['rev-parse', 'HEAD'], { cwd: path });
    if (head.ok && head.stdout === commit) return;
    throw new Error(`refresh worktree ${path} exists at ${head.stdout || 'an unreadable head'}, not ${commit}`);
  }
  const added = await gitA.execAsync(git, ['worktree', 'add', '--detach', path, commit], { cwd: repoPath });
  if (!added.ok) throw new Error(`create refresh worktree failed: ${added.stderr || `exit ${added.status}`}`.slice(0, 500));
}

/** The merge tree to gate ({ tree }), or why the base and the pull request need an AI round instead ({ reason, shared }). */
function refreshPlan(git, repoPath, baseSha, sha) {
  const ours = gitA.changedPaths({ git, path: repoPath, from: baseSha, to: sha });
  const theirs = gitA.changedPaths({ git, path: repoPath, from: sha, to: baseSha });
  if (!ours || !theirs) return { reason: 'the changed files could not be read' };
  const fold = (path) => path.toLowerCase();
  const moved = new Set(theirs.map(fold));
  const shared = ours.filter((path) => moved.has(fold(path)));
  if (shared.length) return { reason: `the base changed ${shared.length} file(s) this pull request changed too`, shared: shared.slice(0, 20) };
  const check = gitA.mergeCheck({ git, repoPath, baseSha, sha });
  if (!check.clean) return { reason: 'the merge has conflicts', shared: check.paths.slice(0, 20) };
  return { tree: check.tree };
}

const sameCommand = (a, b) => Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b);

/**
 * The refresh records that still count under the repository's current refresh `command`: a pass whose gate ran another
 * command (its started row recorded it) no longer counts once the command changed, so it is dropped with everything
 * before it, and a new refresh runs with the current command. Without `command`, all records. With `host` (the name of
 * the repository's required test host, or null), a pass counts only when it was checked there, or, without one, only
 * when it was checked here (AW-026).
 */
function counting(rows, command, host = undefined) {
  if (command === undefined) return rows;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].kind !== 'merge-refresh-passed') continue;
    const started = rows.slice(0, i).findLast((row) => row.kind === 'merge-refresh-started');
    if (!sameCommand(started?.detail.command, command) || (host !== undefined && (started?.detail.host ?? null) !== host)) return rows.slice(i + 1);
  }
  return rows;
}

/**
 * The tree whose gate passed for one verified head against one base, or null. With `command` (the repository's current
 * refresh command), only a pass under that command counts: ordering uses it (merge.mjs refreshedOnBase). Without it, any
 * pass, read-only: the local merge gate uses it after a crash to recognize the refreshed merge commit it requested
 * (merge.mjs mergeLocal), whose tree is the same merge result whichever command gated it.
 */
export function passedTree(store, campaignId, taskId, sha, base, command = undefined) {
  const done = counting(records(store, campaignId, taskId, sha, base), command).find((row) => row.kind !== 'merge-refresh-started');
  return done?.kind === 'merge-refresh-passed' && typeof done.detail.tree === 'string' ? done.detail.tree : null;
}

/**
 * One step of the refresh of `item` against `baseSha`, inside the merge pass and holding the campaign lease (`ctx`).
 * Returns { tree, next: 'merge' } when the exact merge result, `tree`, passed the gate (with a required test host also
 * `commit`, the local merge commit that host passed), { next: 'wait', reason } while the gate runs, { next: 'repair', detail } when the integration repair must
 * run instead (`detail` goes into its finding), or, only with a required test host, { next: 'not-done', reason } when
 * that host gave no counted answer within HOST_WAIT_LIMIT_MS.
 */
export async function refreshStep(controller, ctx, item, repoPath, baseSha, settings) {
  const { store } = controller, git = controller.cmd.git, { campaignId, decl, task } = item;
  const sha = task.verified_sha, key = { task: task.task_id, sha, base: baseSha }, now = controller.now();
  const journal = (kind, detail) => controller.fenced(ctx, () => store.journal(campaignId, kind, { ...key, ...detail }, now));
  const all = records(store, campaignId, task.task_id, sha, baseSha);
  // AW-026: the repository's required test host, which then checks the merge result instead of a local gate.
  const host = controller.requiredHost?.(decl) ?? null;
  // A pass under another command than the repository's current one, or checked elsewhere than the repository's required
  // test host now asks, no longer counts: a new refresh runs (counting).
  const seen = counting(all, settings.command, host?.name ?? null);
  const done = seen.find((row) => row.kind !== 'merge-refresh-started');
  const commitOf = (row) => row?.detail.commit ?? seen.find((entry) => entry.kind === 'merge-refresh-started')?.detail.commit ?? null;
  if (done?.kind === 'merge-refresh-passed') return { tree: done.detail.tree, ...(host ? { commit: commitOf(done) } : {}), next: 'merge' };
  if (done) return { next: 'repair', detail: done.detail.reason };
  const fail = (reason, extra = {}) => {
    journal('merge-refresh-failed', { reason, ...extra });
    controller.log(`refresh of ${campaignId}/${task.task_id} against ${baseSha}: ${reason}`);
    return { next: 'repair', detail: reason };
  };

  const started = seen.find((row) => row.kind === 'merge-refresh-started');
  if (!started) {
    let plan;
    try { plan = refreshPlan(git, repoPath, baseSha, sha); } catch (error) { return fail(`the merge could not be computed: ${error.message}`); }
    if (!plan.tree) return fail(plan.reason, plan.shared ? { paths: plan.shared } : {});
    // A refresh after one whose pass no longer counts gets a worktree of its own; the first keeps the usual name.
    const attempt = all.filter((row) => row.kind === 'merge-refresh-started').length;
    const path = join(controller.repo(decl).worktreeRoot, `${gitA.workspaceName(campaignId, task.task_id)}-refresh-${sha.slice(0, 12)}-${baseSha.slice(0, 12)}${attempt ? `-${attempt + 1}` : ''}`);
    let detail;
    try {
      const commit = gitA.exec(git, [...IDENTITY, 'commit-tree', plan.tree, '-p', baseSha, '-p', sha, '-m', `AIWorks refresh: ${sha} merged with ${baseSha} (local only)`], { cwd: repoPath });
      if (!commit.ok) throw new Error(`commit-tree failed: ${commit.stderr || `exit ${commit.status}`}`);
      await checkout(git, repoPath, path, commit.stdout, controller.repo(decl).worktreeRoot);
      // Recorded before the gate starts: after a crash here the next pass finds the worktree and starts the gate.
      detail = { tree: plan.tree, commit: commit.stdout, path, command: settings.command, ...(host ? { host: host.name } : {}) };
      journal('merge-refresh-started', detail);
      if (!host) startGate(path, settings.command);
    } catch (error) {
      return fail(`the refresh could not start: ${error.message}`);
    }
    // With a required test host, the merge commit is asked of that host at once (hostStep); no gate runs here.
    if (host) return hostStep(controller, ctx, item, host, { at: now, detail }, { fail, journal, baseSha });
    controller.log(`refresh of ${campaignId}/${task.task_id}: gate started on the merge with ${baseSha} in ${path}`);
    return { next: 'wait', reason: `the base moved without touching this pull request; the gate runs on the merge result (${baseSha.slice(0, 12)})` };
  }

  // The required test host changed while this refresh waited: its result proves nothing the repository now asks for.
  if ((started.detail.host ?? null) !== (host?.name ?? null)) return fail('the required test host of this repository changed while the refresh waited');
  if (host) return hostStep(controller, ctx, item, host, started, { fail, journal, baseSha });
  const { path } = started.detail;
  const run = readGateRun(path);
  if (run?.exit === null || run === null) {
    const pid = gatePid(path);
    // The caller can stop waiting without freeing custody. The helper bounds and drains its own command job;
    // only its exact process identity and a completed drain can release the shared host slot.
    if (now - started.at > settings.timeoutMs) {
      return fail(`the gate did not finish within ${Math.round(settings.timeoutMs / 60_000)} minutes`);
    }
    // A gate that ended without an exit code (a supervisor restart, a reboot) starts again in the same worktree. A reused
    // process id reads as alive, so that gate waits out its bound instead, which is slow but safe.
    if (pid === null || !alive(pid)) {
      try { startGate(path, started.detail.command ?? settings.command); } catch (error) { return fail(`the gate could not restart: ${error.message}`); }
      controller.log(`refresh of ${campaignId}/${task.task_id}: gate restarted in ${path}`);
    }
    return { next: 'wait', reason: `the gate runs on the merge result (${baseSha.slice(0, 12)})` };
  }
  const failure = gateFailure(run);
  // Its results go to the test cache (test-cache.mjs): failures always, passes only from the confirmed checkout below.
  const results = (green) => controller.testCache && recordGateResults(controller, ctx, { repository: controller.baseRepository(decl, controller.repo(decl)),
    repoPath, sha: started.detail.commit, dir: path, green });
  if (failure) { results(false); return fail(`the gate on the merge result ${failure}`, { summary: run.summary }); }
  // The pass counts only for the checkout it was meant for: still at the recorded commit, whose tree is the merge tree.
  const head = gitA.exec(git, ['rev-parse', 'HEAD', 'HEAD^{tree}'], { cwd: path });
  if (!head.ok || head.stdout.split(/\s+/).join(' ') !== `${started.detail.commit} ${started.detail.tree}`) {
    return fail(`the gate passed, but its checkout is no longer at the merge result ${started.detail.commit}`);
  }
  journal('merge-refresh-passed', { tree: started.detail.tree, summary: run.summary });
  results(true);
  controller.log(`refresh of ${campaignId}/${task.task_id}: the merge with ${baseSha} passed the gate`);
  // A gate that ran a command the repository no longer has does not merge: the next pass gates again (counting).
  if (!sameCommand(started.detail.command, settings.command)) {
    return { next: 'wait', reason: `the refresh command changed while its gate ran; the merge result (${baseSha.slice(0, 12)}) is gated again` };
  }
  return { tree: started.detail.tree, next: 'merge' };
}

/**
 * The refresh of a repository with a required test host (AW-026), once its merge commit and worktree exist (`started`):
 * the host's receipt of exactly that commit and tree decides. A pass is recorded as `merge-refresh-passed` and merges;
 * a counted failure is a failed refresh (integration repair); otherwise the step waits with no run, asking the host
 * through a `check-service-requested` record (sent as a bundle from the refresh worktree) and again HOST_RECHECK_MS after
 * each answer that did not count. After HOST_WAIT_LIMIT_MS from the refresh's start it ends as not done.
 */
function hostStep(controller, ctx, item, host, started, { fail, journal, baseSha }) {
  const { store } = controller, { campaignId, decl, task } = item, now = controller.now();
  const { commit, tree, path } = started.detail, repository = decl.target.repository;
  const receipt = latestReceipt(store, campaignId, host.name, commit);
  const outcome = receiptOutcome(receipt, expectedReceipt(host, repository, { sha: commit, tree }));
  if (outcome.passed) {
    journal('merge-refresh-passed', { tree, commit, host: host.name, summary: receipt.summary ?? null });
    controller.log(`refresh of ${campaignId}/${task.task_id}: the merge with ${baseSha} passed on test host ${host.name}`);
    return { tree, commit, next: 'merge' };
  }
  if (outcome.failed) return fail(`the gate on the merge result failed on test host ${host.name}: ${receipt.summary ?? 'no summary'}`, { summary: receipt.summary ?? null });
  if (now - started.at > HOST_WAIT_LIMIT_MS) {
    return { next: 'not-done', reason: `no progress: waited ${HOST_WAIT_LIMIT_MS / 3600_000} hours for the required test host ${host.name} to check the merge result; last: ${outcome.waiting}` };
  }
  const next = nextRequest(requestsOf(store, campaignId, host.name, commit), receipt, now, HOST_RECHECK_MS);
  if (next) {
    controller.fenced(ctx, () => store.journal(campaignId, REQUESTED, { task: task.task_id, service: host.name, sha: commit,
      project: host.projects[repository.toLowerCase()].projectId, path, purpose: 'refresh', attempt: next.attempt }, now));
    controller.log(`refresh of ${campaignId}/${task.task_id}: the merge with ${baseSha} is asked of test host ${host.name} (request ${next.attempt})`);
  }
  return { next: 'wait', reason: `the merge result (${baseSha.slice(0, 12)}) waits for test host ${host.name}` };
}
