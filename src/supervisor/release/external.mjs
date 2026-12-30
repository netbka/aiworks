// The independent reviewer hands off an exact acceptance in the installation's private store.
// Neither the target checkout nor PR prose, labels or comments can supply it.
import { lstatSync, readFileSync } from 'node:fs';
import { integratedPullRequestAsync } from '../adapters/github.mjs';
import { changedPaths, exec, isAncestor } from '../adapters/git.mjs';
import { gateFailure } from '../gate.mjs';
import { mergeReceiptProblem } from '../host-receipt.mjs';
import { acceptanceMode, projectOf, protectedAreasFor, protectedPaths } from '../project-settings.mjs';
import { recordDigest } from './authorization.mjs';
import { authorityChange } from './authority-path.mjs';
import { releasePath } from './paths.mjs';
import { releaseGate } from './state.mjs';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const session = (value) => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);

export function externalDestination(c, target) {
  const opt = c.config.release?.externalMerges?.[target.projectId];
  return opt?.baseBranch === target.baseBranch && typeof opt?.destination === 'string' && opt.destination &&
    c.merges.repositories.has(target.repository.toLowerCase()) ? opt.destination : null;
}

function reviewBytes(c, commit) {
  const file = releasePath(c.dataDir, 'reviews', commit + '.json');
  const info = lstatSync(file, { throwIfNoEntry: false });
  return info?.isFile() && info.nlink === 1 && info.size <= 16384 ? readFileSync(file) : null;
}

// Re-read the private decision before each forward effect. Removing it withdraws consent.
export function externalProblem(c, campaign, grant, event, destination, live) {
  const decl = campaign.declaration, { target } = decl;
  if (externalDestination(c, target) !== destination || event.destination !== destination ||
      grant.base !== event.mergeCommit || grant.digest !== event.grantDigest ||
      c.merges.held.has(event.url.toLowerCase()) || (live && live.revision !== event.from)) {
    return 'The reviewed external merge, destination, release grant or live predecessor changed';
  }
  if (protectedPaths(protectedAreasFor(c.store, campaign), event.paths).length) return 'The external change touches a protected area';
  const host = mergeReceiptProblem(c.store, c.config, c.dataDir, {
    campaignId: campaign.id, repository: target.repository, sha: event.sha, tree: event.tree });
  if (host) return host;
  if (!event.reviewDigest) return null; // A campaign task has its own verifier and acceptance checks.
  if (acceptanceMode(c.store, projectOf(decl)) !== 'automatic' ||
      c.store.get('SELECT 1 FROM tasks WHERE verified_sha=? OR head_sha=? OR lower(pr_url)=lower(?)', event.sha, event.sha, event.url)) {
    return 'This head needs its own campaign acceptance';
  }
  const bytes = reviewBytes(c, event.mergeCommit);
  return bytes && recordDigest(bytes) === event.reviewDigest ? null : 'The private external review was withdrawn or changed';
}

// Only the actual two-parent tip can take this path. The first parent must already be
// included in the verified head, and a merge resolution must not have changed its tree.
export function tipParents(c, repo, base) {
  if (!sha(base)) return null;
  const git = (...args) => exec(c.cmd.git, args, { cwd: repo.path, timeoutMs: 30_000 });
  const shown = git('show', '-s', '--format=%P', base);
  const [first, head, ...more] = shown.stdout.split(' ');
  if (!shown.ok || more.length || !sha(first) || !sha(head) || !git('merge-base', '--is-ancestor', first, head).ok) return null;
  const trees = git('rev-parse', head + '^{tree}', base + '^{tree}');
  const [a, b] = trees.stdout.split(/\r?\n/);
  if (!trees.ok || !sha(a) || a !== b) return null;
  return { first, head, tree: a };
}

export function outsideTask(store, project, head) {
  return store.get(`SELECT j.campaign_id, j.detail FROM journal j JOIN campaigns c ON c.id=j.campaign_id
    WHERE j.kind='merged-outside' AND json_extract(j.detail,'$.sha')=? AND json_extract(c.declaration,'$.target.projectId')=?
    ORDER BY j.seq DESC LIMIT 1`, head, project);
}

export async function confirmExternal(c, ctx, decl, repo, grant, destination) {
  const { projectId: project, repository, baseBranch } = decl.target;
  const mergeCommit = grant.base;
  const stopped = releaseGate({ config: c.config, dataDir: c.dataDir, store: c.store, project, destination, grant });
  if (stopped) throw new Error(stopped);
  const tip = tipParents(c, repo, mergeCommit);
  if (!tip) throw new Error('The current tip is not a two-parent merge preserving the complete PR tree');
  const { first, head } = tip;
  const prior = c.store.get("SELECT eligibility FROM releases WHERE project=? AND destination=? AND state='accepted' ORDER BY updated_at DESC LIMIT 1",
    project, destination)?.eligibility?.inputs?.evidence?.merged?.mergeCommit;
  const recorded = c.config.release.deployedRevisions?.[project]?.[destination];
  const ancestor = (a, b) => sha(a) && sha(b) && isAncestor({ git: c.cmd.git, path: repo.path, ancestor: a, descendant: b });
  const from = prior && (!recorded || ancestor(recorded, prior)) ? prior : recorded;
  if (!ancestor(from, first)) throw new Error('No known deployed predecessor of this external merge');
  const paths = changedPaths({ git: c.cmd.git, path: repo.path, from, to: mergeCommit });
  if (!paths?.length) throw new Error('No readable changes to release');
  const event = { sha: head, tree: tip.tree, mergeCommit, destination, grantDigest: grant.digest, external: true, from, paths };
  const known = outsideTask(c.store, project, head);
  if (known) {
    const task = c.store.task(ctx.id, known.detail.task);
    if (known.campaign_id !== ctx.id || !task?.pr_url || task.pr_url !== known.detail.url || task.verified_sha !== head) return;
    Object.assign(event, { task: task.task_id, url: task.pr_url });
  } else {
    const bytes = reviewBytes(c, mergeCommit);
    if (!bytes) throw new Error(`External tip ${mergeCommit} needs an independent review in releases/reviews/${mergeCommit}.json`);
    let review;
    try { review = JSON.parse(bytes); } catch { throw new Error('Unreadable private external review'); }
    const r = review ?? {};
    if (r.repository !== repository || r.baseBranch !== baseBranch || r.destination !== destination || r.grantDigest !== grant.digest ||
        r.mergeCommit !== mergeCommit || r.head !== head || r.from !== from || !Number.isSafeInteger(r.pull) || r.pull < 1 ||
        !session(r.implementer) || !session(r.verifier) || r.implementer.toLowerCase() === r.verifier.toLowerCase() || r.verdict !== 'accepted' ||
        r.ownerReserved !== false || r.independent !== true || r.gate?.sha !== head || r.gate.exit !== '0' ||
        r.gate.cached !== false || gateFailure(r.gate) || typeof r.report !== 'string' || !r.report.trim()) {
      throw new Error('The external review lacks independent acceptance and full checks of this exact release');
    }
    Object.assign(event, { task: 'pull/' + r.pull, url: `https://github.com/${repository}/pull/${r.pull}`,
      reviewDigest: recordDigest(bytes), reportDigest: recordDigest(r.report), implementer: r.implementer, verifier: r.verifier });
  }
  const problem = externalProblem(c, c.store.campaign(ctx.id), grant, event, destination) ?? authorityChange(c, decl, repo.path, event.from, mergeCommit);
  if (problem) throw new Error(problem);
  const receipt = await integratedPullRequestAsync({ ...c.githubReads(), repository, url: event.url, headSha: head, baseBranch });
  if (receipt !== mergeCommit) throw new Error('GitHub did not confirm this exact merged PR, head and base');
  c.fenced(ctx, () => c.store.journal(ctx.id, 'release-merge-confirmed', event, c.now()));
}
