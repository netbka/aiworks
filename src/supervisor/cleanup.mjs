// Cleanup after finished work (PROJECT_WORKSPACE_PLAN 6.8c, slice CLN1; decision (l) of section 8). Built switched off:
// nothing here runs unless config.json says "cleanup": { "enabled": true }; absent or any other value is off. CLN2
// switches it on through the upgrade procedure.
//
// A task is finished when it has no open operation and either the trusted main contains its verified commit or its
// campaign is finished or cancelled. Its worktrees are the workspaces its operations recorded; a coordinator or planning
// checkout is owned by the coordinator runs that recorded it, and is finished when none of them is open. Only a
// registered worktree inside its registered folder is removed, with `git worktree remove` (never --force); one with
// changes, untracked files or ignored files other than installed dependencies is kept and reported, and so is a
// worktree nobody owns. A local task branch goes with
// `git branch -d` (never -D) only when the trusted main contains its tip. Nothing deletes a remote branch or a run
// directory; the one folder removed recursively is a finished run's throwaway Chrome profile. Each worktree or branch
// removal is journaled `cleanup-started` before and `cleanup-finished` after, so a restart settles an interrupted one
// from what git shows and never repeats it.
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as gitA from './adapters/git.mjs';
import { GATE_FILES } from './gate.mjs';
import { LANE as COORDINATOR_LANE, coordinatorWorktreeRoot } from './coordinator.mjs';
import { isLocalTarget } from './local-candidates.mjs';

const SHA = /^[0-9a-f]{40}$/;
const OPEN = ['recorded', 'dispatched'];
const GATE_NAMES = new Set(Object.values(GATE_FILES));

export const cleanupEnabled = (config) => config?.cleanup?.enabled === true && (config.cleanup.repositories === undefined ||
  Array.isArray(config.cleanup.repositories) && config.cleanup.repositories.every((repo) => typeof repo === 'string' && repo.trim()));
const allowed = (ctl, repository) => ctl.config.cleanup.repositories === undefined ||
  ctl.config.cleanup.repositories.some((repo) => repo.toLowerCase() === repository?.toLowerCase());

/**
 * Ignored paths a finished worktree of this repository may lose with it, besides installed dependencies and Python
 * bytecode caches: config.json `cleanup.disposable` maps a repository name to relative paths of ignored build output or
 * test state, each ending in `/` (a folder) or naming one file, as `git status --ignored` prints them. Anything else
 * ignored still keeps the worktree. A malformed entry adds nothing.
 */
export function disposablePaths(config, repository) {
  const map = config?.cleanup?.disposable;
  if (!map || typeof map !== 'object' || Array.isArray(map) || !repository) return [];
  const found = Object.entries(map).find(([name]) => name.toLowerCase() === repository.toLowerCase())?.[1];
  return Array.isArray(found) ? found.filter((path) => typeof path === 'string' && path && !isAbsolute(path) && !path.startsWith('/')
    && !/[\\:]/.test(path) && !path.split('/').includes('..')) : [];
}

// Per controller: when the last pass ran, whether interrupted removals were settled, and what was already reported kept.
const memory = new WeakMap();

/**
 * A path by name with each Windows short (8.3) component, such as AIWORK~1, written by its long name: git lists a
 * worktree by the name it was added with, while a workspace or temp folder may carry the short one. Links and junctions
 * are never followed here; insideRoot still checks where they lead.
 */
function longName(path) {
  const full = resolve(path);
  if (process.platform !== 'win32' || !full.includes('~') || full.startsWith('\\')) return full;
  const [head, ...parts] = full.split(sep);
  let out = head + sep;
  for (const part of parts) {
    let next = join(out, part);
    if (part.includes('~')) {
      // A volume mounted into the folder resolves to a drive root, whose name is empty: keep the folder's own name then.
      try { const name = lstatSync(next).isSymbolicLink() ? '' : basename(realpathSync.native(next)); if (name) next = join(out, name); } catch { /* absent: keep the name */ }
    }
    out = next;
  }
  return out;
}
const key = (path) => (process.platform === 'win32' ? longName(path).toLowerCase() : resolve(path));
const within = (root, path) => {
  const rel = relative(root, path);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
};
/** Inside the registered folder by name and, when it exists, after links are resolved. */
function insideRoot(root, path) {
  if (!root || !within(longName(root), longName(path))) return false;
  if (!existsSync(path)) return true;
  try { return within(realpathSync.native(root), realpathSync.native(path)); } catch { return false; }
}

/**
 * One cleanup pass, at most once per integrationPollMs. Returns { removed, deleted, kept } (paths and branches), or null
 * when it did not run: switched off, unmerged runtime code (AW-005), or not yet due. Every Git call of the pass awaits
 * its process, and the Git reads of a repository do not grow with its number of finished tasks (aiworks#119): one
 * synchronous rev-parse per finished task held the event loop past the lease on every pass of a large installation.
 */
export async function cleanupPass(ctl) {
  if (!cleanupEnabled(ctl.config) || ctl.unmergedRevision()) return null;
  const state = memory.get(ctl) ?? { checkedAt: -Infinity, reconciled: false, reported: new Set() };
  memory.set(ctl, state);
  const now = ctl.now();
  if (state.checkedAt + ctl.config.integrationPollMs > now) return null;
  state.checkedAt = now;
  if (!state.reconciled) { await reconcile(ctl); state.reconciled = true; }
  const report = { removed: [], deleted: [], kept: [] };
  const keep = (campaignId, item) => {
    report.kept.push(item);
    const seen = `${item.path ?? item.branch}\n${item.reason}`;
    if (state.reported.has(seen)) return;
    state.reported.add(seen);
    ctl.store.journal(campaignId, 'cleanup-kept', item, ctl.now());
  };
  for (const repo of repositories(ctl)) await cleanRepository(ctl, repo, report, keep);
  // Shared planning checkouts have no repository scope; a scoped cleanup leaves them alone. Their owners are read after
  // every await of the repositories above (aiworks#140): a coordinator run recorded meanwhile keeps its checkout.
  if (ctl.config.cleanup.repositories === undefined) await cleanCoordinator(ctl, report, keep);
  report.profiles = await removeBrowserProfiles(ctl);
  if (report.removed.length || report.deleted.length) ctl.log(`cleanup removed ${report.removed.length} worktrees and ${report.deleted.length} branches`);
  return report;
}

/** A live lease held by another supervisor instance: that instance may be working on it, so nothing is touched. */
function foreignLease(ctl, id) {
  const lease = ctl.store.lease(id);
  return Boolean(lease && lease.instance_id !== ctl.instanceId && lease.expires_at > ctl.now());
}

/** A task that may not lose a worktree or branch now: another instance holds its campaign, or a run of it is open. */
const ownerBusy = (ctl, campaignId, task) => foreignLease(ctl, campaignId) || Boolean(ctl.store.get(
  `SELECT 1 AS v FROM operations WHERE campaign_id = ? AND task_id = ? AND state IN (${OPEN.map(() => '?').join(', ')})`, campaignId, task, ...OPEN));

/** Every campaign grouped by its checkout, with the tasks and recorded workspaces it owns. */
function repositories(ctl) {
  const byPath = new Map();
  for (const c of ctl.store.all('SELECT id, control, declaration FROM campaigns')) {
    if (!allowed(ctl, c.declaration.target.repository)) continue;
    const repo = ctl.checkout(c.declaration);
    if (!repo?.path || !repo.worktreeRoot) continue;
    const entry = byPath.get(key(repo.path)) ?? { path: repo.path, root: repo.worktreeRoot, repository: c.declaration.target.repository, local: true, campaigns: [] };
    if (!isLocalTarget(c.declaration)) entry.local = false;
    entry.campaigns.push(c);
    byPath.set(key(repo.path), entry);
  }
  return [...byPath.values()];
}

async function cleanRepository(ctl, repo, report, keep) {
  const git = ctl.cmd.git;
  const list = await gitA.worktreeListAsync({ git, repoPath: repo.path });
  if (!list) { keep(null, { path: repo.path, reason: 'worktree-list-unreadable' }); return; }
  const registered = new Map(list.slice(1).map((wt) => [key(wt.path), wt]));
  // The trusted main: origin/main as the supervisor fetches it, or the trusted tip of local main when self-hosted.
  const main = repo.local || !repo.repository ? null : (await ctl.fetchBase(repo.path, 'main', repo.repository)).sha;
  // Every task branch and which of them main contains, read once for the repository (aiworks#119); null when unreadable.
  const branches = SHA.test(main ?? '') ? await gitA.branchTipsAsync({ git, repoPath: repo.path, prefix: 'campaign', mergedInto: main }) : null;
  const contained = async (sha) => SHA.test(sha ?? '') && SHA.test(main ?? '') && await gitA.isAncestorAsync({ git, path: repo.path, ancestor: sha, descendant: main });
  const coordinator = coordinatorOwners(ctl);
  const owners = new Map(), finishedTasks = [];
  for (const c of repo.campaigns) {
    const terminal = ['finished', 'cancelled'].includes(c.control), foreign = foreignLease(ctl, c.id), local = isLocalTarget(c.declaration);
    for (const task of ctl.store.tasks(c.id)) {
      const ops = ctl.store.all('SELECT workspace, state, run_dir, kind FROM operations WHERE campaign_id = ? AND task_id = ? ORDER BY seq', c.id, task.task_id);
      const branch = gitA.branchName(c.id, task.task_id, ops.findLast((op) => op.kind === 'implement')?.workspace);
      // A done task of an active campaign is finished once main contains its verified commit. That decides something only
      // for a registered worktree of the task or a branch of it, so main is asked about no other task.
      const removable = () => ops.some((op) => registered.has(key(op.workspace))) || (!local && Boolean(branches?.tips.has(branch)));
      const finished = !foreign && !ops.some((op) => OPEN.includes(op.state)) && (terminal || (task.state === 'done' && removable() && await contained(task.verified_sha)));
      for (const op of ops) owners.set(key(op.workspace), { campaignId: c.id, task: task.task_id, finished, runDir: op.run_dir, path: op.workspace });
      if (finished && !local) finishedTasks.push({ campaignId: c.id, task: task.task_id, branch });
    }
  }
  for (const [path, wt] of registered) {
    if (owners.has(path) || coordinator.has(path)) continue;
    if (within(longName(repo.root), longName(wt.path))) keep(null, { path: wt.path, reason: 'unowned' });
  }
  const extra = disposablePaths(ctl.config, repo.repository);
  for (const [path, owner] of owners) {
    const wt = registered.get(path);
    if (!wt || !owner.finished) continue;
    if (!insideRoot(repo.root, wt.path)) { keep(owner.campaignId, { path: wt.path, task: owner.task, reason: 'outside-root' }); continue; }
    // Without blocking the event loop (aiworks#39): a removal deletes every file of the checkout and can take minutes. The
    // removals before it awaited, so its owner is checked again: no other instance holds it and no run of its task opened.
    if (ownerBusy(ctl, owner.campaignId, owner.task)) continue;
    // A worktree its status or its commit keeps is kept from asynchronous reads (aiworks#119), so a pass over many kept
    // worktrees never blocks; for one it may remove, startRemoval reads both again just before its record.
    const blocker = await removalBlocker(git, repo.path, wt, extra);
    if (blocker) { keep(owner.campaignId, { path: wt.path, task: owner.task, run: owner.run, ...blocker }); continue; }
    if (ownerBusy(ctl, owner.campaignId, owner.task)) continue;
    const removal = startRemoval(ctl, repo.path, wt, owner, keep, extra);
    if (removal) finishRemoval(ctl, removal, await gitA.removeWorktreeAsync({ git, repoPath: repo.path, path: wt.path }), report, keep);
  }
  if (!SHA.test(main ?? '')) return;
  // Without the listing nothing is deleted this pass: no branch is judged from a failed or partial read.
  if (!branches) { keep(null, { path: repo.path, reason: 'branch-list-unreadable' }); return; }
  const checkedOut = new Set((await gitA.worktreeListAsync({ git, repoPath: repo.path }) ?? list).map((wt) => wt.branch).filter(Boolean));
  for (const { campaignId, task, branch } of finishedTasks) {
    const tip = branches.tips.get(branch);
    if (!tip) continue;
    if (checkedOut.has(branch)) { keep(campaignId, { branch, task, reason: 'checked-out' }); continue; }
    if (!branches.merged.has(branch)) { keep(campaignId, { branch, task, reason: 'not-in-main' }); continue; }
    // The deletions before it awaited: its owner is checked again, as a worktree's is before its removal.
    if (ownerBusy(ctl, campaignId, task)) continue;
    const started = ctl.store.journal(campaignId, 'cleanup-started', { action: 'delete-branch', task, branch, sha: tip, repoPath: repo.path }, ctl.now());
    const result = await gitA.deleteMergedBranchAsync({ git, repoPath: repo.path, branch });
    const reason = result.ok ? null : (result.stderr || result.error || `exit ${result.status}`).slice(0, 300);
    ctl.store.journal(campaignId, 'cleanup-finished', { started, outcome: result.ok ? 'deleted' : 'kept', reason }, ctl.now());
    if (result.ok) report.deleted.push(branch); else keep(campaignId, { branch, task, reason: 'git-refused' });
  }
}

/**
 * What keeps a worktree from removal, read without blocking the event loop: { reason, entries? } as startRemoval keeps it
 * (locked, status-unreadable, ignored-files, changes, unreferenced-commit), or null when nothing does.
 */
async function removalBlocker(git, repoPath, wt, extra) {
  if (wt.locked) return { reason: 'locked' };
  if (!existsSync(wt.path)) return null;
  const changes = await gitA.worktreeChangesAsync({ git, path: wt.path });
  if (changes === null) return { reason: 'status-unreadable' };
  const blocked = changesBlocker(changes, extra);
  if (blocked) return blocked;
  if (!wt.branch && !(await gitA.execAsync(git, ['for-each-ref', '--count=1', '--contains', wt.head, 'refs/heads', 'refs/remotes', 'refs/aiworks'], { cwd: repoPath })).stdout) {
    return { reason: 'unreferenced-commit' };
  }
  return null;
}

const gateArtifact = (entry) => /^(\?\?|!!) /.test(entry) && GATE_NAMES.has(entry.slice(3));
/** Why a worktree with these status entries is kept ({ reason, entries }), or null: its changes are only disposable ones. */
function changesBlocker(changes, extra) {
  const disposable = (entry) => entry.startsWith('!! ') && (/(^|\/)(node_modules|__pycache__)\/$/.test(entry.slice(3)) || extra.includes(entry.slice(3)));
  const ignored = changes.filter((entry) => entry.startsWith('!! ') && !gateArtifact(entry) && !disposable(entry));
  if (ignored.length) return { reason: 'ignored-files', entries: ignored.slice(0, 5) };
  if (changes.some((entry) => !gateArtifact(entry) && !disposable(entry))) return { reason: 'changes', entries: changes.slice(0, 5) };
  return null;
}

/**
 * Remove one finished, owned, registered worktree inside its folder. git deletes ignored files with it, so any ignored
 * entry keeps the worktree unless it is an installed node_modules directory, a __pycache__ directory, a path the
 * repository's `cleanup.disposable` lists, or a gate file. The verifier's gate files at
 * its root are copied into the owning run directory first: git would delete them when ignored, and refuse the removal
 * when untracked. The removal itself is git's: startRemoval journals it and returns what finishRemoval records once git
 * ended, or null when the worktree is kept. Between the two, nothing but the `git worktree remove` runs.
 */
function startRemoval(ctl, repoPath, wt, owner, keep, extra = []) {
  const git = ctl.cmd.git, item = { path: wt.path, task: owner.task, run: owner.run };
  if (wt.locked) { keep(owner.campaignId, { ...item, reason: 'locked' }); return; }
  const present = existsSync(wt.path);
  const changes = present ? gitA.worktreeChanges({ git, path: wt.path }) : [];
  if (changes === null) { keep(owner.campaignId, { ...item, reason: 'status-unreadable' }); return; }
  const blocked = changesBlocker(changes, extra);
  if (blocked) { keep(owner.campaignId, { ...item, ...blocked }); return; }
  // A detached checkout whose commit no branch or remote ref holds would lose that commit with it.
  if (present && !wt.branch && !gitA.exec(git, ['for-each-ref', '--count=1', '--contains', wt.head, 'refs/heads', 'refs/remotes', 'refs/aiworks'], { cwd: repoPath }).stdout) {
    keep(owner.campaignId, { ...item, reason: 'unreferenced-commit' }); return;
  }
  const gateFiles = present ? [...GATE_NAMES].filter((name) => existsSync(join(wt.path, name))) : [];
  if (gateFiles.length && !preserveGateFiles(wt.path, owner.runDir, gateFiles)) { keep(owner.campaignId, { ...item, reason: 'evidence-not-preserved' }); return; }
  const started = ctl.store.journal(owner.campaignId, 'cleanup-started', { action: 'remove-worktree', ...item, repoPath }, ctl.now());
  // Only the untracked gate files, each one file and already copied; every other file is git's to refuse or delete.
  for (const entry of changes) if (entry.startsWith('?? ')) unlinkSync(join(wt.path, entry.slice(3)));
  return { started, item, campaignId: owner.campaignId, path: wt.path };
}

function finishRemoval(ctl, { started, item, campaignId, path }, result, report, keep) {
  const reason = result.ok ? null : (result.stderr || result.error || `exit ${result.status}`).slice(0, 300);
  ctl.store.journal(campaignId, 'cleanup-finished', { started, outcome: result.ok ? 'removed' : 'kept', reason }, ctl.now());
  if (result.ok) report.removed.push(path); else keep(campaignId, { ...item, reason: 'git-refused' });
}

/**
 * A finished run's throwaway Chrome profile (browser-mcp.mjs, about 100 MB each): Chrome's caches and downloaded models,
 * no evidence. browser-mcp tries to remove it when it exits, but Windows keeps Chrome's files locked for a moment after
 * the kill, and a hard stop skips it, so it stayed in every run directory. Only `<dataDir>/runs/<operation>/chrome-profile`
 * of an operation that is no longer recorded or dispatched goes; the rest of the run directory stays. A profile still
 * locked is tried again on a later pass. Returns how many were removed.
 */
export async function removeBrowserProfiles(ctl) {
  if (!ctl.dataDir) return 0;
  const runs = resolve(ctl.dataDir, 'runs');
  let removed = 0;
  for (const op of ctl.store.all(`SELECT id, campaign_id, run_dir FROM operations WHERE state NOT IN (${OPEN.map(() => '?').join(', ')}) AND run_dir IS NOT NULL`, ...OPEN)) {
    const runDir = resolve(op.run_dir);
    if (relative(runs, runDir) !== basename(runDir)) continue;
    const profile = join(runDir, 'chrome-profile');
    try { if (!existsSync(profile) || lstatSync(profile).isSymbolicLink() || !lstatSync(profile).isDirectory()) continue; } catch { continue; }
    // Awaited, so a pass over many profiles never holds the event loop (aiworks#119).
    try { await rm(profile, { recursive: true, force: true, maxRetries: 2 }); removed++; }
    catch { /* still locked: a later pass */ }
  }
  if (removed) ctl.store.journal(null, 'cleanup-browser-profiles', { removed }, ctl.now());
  return removed;
}

/** Copy each gate file into the run directory under a name of this worktree; an identical earlier copy counts. */
function preserveGateFiles(path, runDir, names) {
  if (!runDir || !existsSync(runDir)) return false;
  for (const name of names) {
    const from = join(path, name), to = join(runDir, `worktree-${basename(path)}-${name}`);
    try {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST' || !readFileSync(from).equals(readFileSync(to))) return false;
    }
  }
  return true;
}

/** Coordinator and planning checkouts by path: owned by the coordinator runs that recorded them. */
function coordinatorOwners(ctl) {
  const owners = new Map();
  for (const run of ctl.store.all('SELECT id, workspace, state, run_dir FROM coordinator_runs ORDER BY created_at')) {
    const previous = owners.get(key(run.workspace));
    owners.set(key(run.workspace), { campaignId: COORDINATOR_LANE, run: run.id, runDir: run.run_dir, path: run.workspace,
      finished: (previous?.finished ?? true) && !OPEN.includes(run.state) });
  }
  return owners;
}

/** Whether the coordinator lane may lose a checkout now: no other instance holds it and no boundary violation is open. */
function coordinatorFree(ctl) {
  // A boundary violation keeps every coordinator checkout until the owner has inspected it and cleared the lane.
  return !foreignLease(ctl, COORDINATOR_LANE) && !ctl.store.get("SELECT 1 AS v FROM meta WHERE key = 'coordinator_violation'");
}

async function cleanCoordinator(ctl, report, keep) {
  const owners = coordinatorOwners(ctl);
  if (!owners.size || !coordinatorFree(ctl)) return;
  const root = coordinatorWorktreeRoot(ctl);
  for (const owner of owners.values()) {
    if (!owner.finished || !existsSync(owner.path)) continue;
    // The checkout's own repository lists it; the first entry is that repository's main checkout. Read without blocking
    // (aiworks#119): its runs and the lane are read again in the transaction below, which decides.
    const list = await gitA.worktreeListAsync({ git: ctl.cmd.git, repoPath: owner.path });
    const wt = list?.slice(1).find((entry) => key(entry.path) === key(owner.path));
    if (!wt) continue;
    if (!insideRoot(root, wt.path)) { keep(COORDINATOR_LANE, { path: wt.path, run: owner.run, reason: 'outside-root' }); continue; }
    // Checkouts are reused across runs, and a run is recorded inside an IMMEDIATE transaction (coordinator.mjs). The last
    // check of its runs and the removal share one, so no run is recorded for this checkout between them. That removal
    // therefore stays blocking: a transaction is never held across an await.
    ctl.store.tx(() => {
      const current = coordinatorOwners(ctl).get(key(owner.path));
      if (current?.finished !== true || !coordinatorFree(ctl)) return;
      const removal = startRemoval(ctl, list[0].path, wt, current, keep);
      if (removal) finishRemoval(ctl, removal, gitA.removeWorktree({ git: ctl.cmd.git, repoPath: list[0].path, path: wt.path }), report, keep);
    });
  }
}

/** After a restart: settle every removal journaled as started but never finished, from what git shows now. */
async function reconcile(ctl) {
  const git = ctl.cmd.git;
  const open = ctl.store.all(`SELECT s.seq, s.campaign_id, s.detail FROM journal s WHERE s.kind = 'cleanup-started' AND NOT EXISTS
    (SELECT 1 FROM journal f WHERE f.kind = 'cleanup-finished' AND json_extract(f.detail, '$.started') = s.seq) ORDER BY s.seq`);
  for (const { seq, campaign_id: campaignId, detail } of open) {
    if (!allowed(ctl, ctl.store.campaign(campaignId)?.declaration?.target?.repository)) continue;
    let done;
    if (detail.action === 'remove-worktree') {
      const list = await gitA.worktreeListAsync({ git, repoPath: detail.repoPath });
      done = Boolean(list) && !list.some((wt) => key(wt.path) === key(detail.path)) && !existsSync(detail.path);
    } else {
      done = existsSync(detail.repoPath) && !(await gitA.execAsync(git, ['rev-parse', '--verify', '--quiet', `refs/heads/${detail.branch}`], { cwd: detail.repoPath })).ok;
    }
    // Not done: the next pass decides again from its own checks; nothing is retried from this record.
    ctl.store.journal(campaignId, 'cleanup-finished', { started: seq, outcome: done ? (detail.action === 'remove-worktree' ? 'removed' : 'deleted') : 'interrupted', reconciled: true }, ctl.now());
  }
}
