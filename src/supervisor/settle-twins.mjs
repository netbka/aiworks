// Settling not-done follow-ups by the same work done elsewhere (#152, #157). An item AIWorks filed for a step it ended as not
// done closes once another campaign did that work and the work landed, never when it was only published: a pull request
// may be closed without a merge, and a cancelled campaign's is never merged (work-list.mjs doneTwins).
// Nothing is remembered between passes and nothing is undone: every pass decides again from the store and the base, so a
// merge recorded while the supervisor was down, or a crash at any point, is settled by the next pass, and a twin that
// never merges simply leaves the item open.
import * as gitA from './adapters/git.mjs';
import { resolveCheckout } from './project-connect.mjs';
import { doneTwins, openNotDoneItems, settleByTwin, WorkListError } from './work-list.mjs';

const SHA = /^[0-9a-f]{40}$/;
// When each controller's last pass ran (memory only).
const checkedAt = new WeakMap();

/**
 * One pass, at most once per integrationPollMs, over the open not-done follow-ups of every campaign, cancelled ones
 * included. The base is read only for a commit twin without a merge record: exact ancestry of its verified head, as a merge
 * by hand leaves it (a squash or rebase merge is not recognised). Not run by unmerged runtime code (AW-005).
 */
export async function settleTwinsPass(ctl) {
  const { store } = ctl;
  if (ctl.unmergedRevision() || (checkedAt.get(ctl) ?? -Infinity) + ctl.config.integrationPollMs > ctl.now()) return;
  checkedAt.set(ctl, ctl.now());
  for (const { number, campaign_id: id, task_id: task } of openNotDoneItems(store)) {
    const twins = doneTwins(store, number);
    let twin = twins.find((row) => row.landed) ?? null;
    for (const row of twin ? [] : twins) {
      const landed = await inBase(ctl, row);
      if (landed) { twin = { ...row, landed }; break; }
    }
    if (!twin) continue;
    const lease = store.acquireLease(id, ctl.instanceId, ctl.now(), ctl.config.leaseMs, ctl.codeRevision);
    if (!lease) { ctl.held.delete(id); continue; }
    ctl.held.set(id, lease.generation);
    ctl.fenced({ id, generation: lease.generation }, () => {
      const now = ctl.now(), by = { campaignId: twin.campaignId, taskId: twin.taskId };
      try {
        if (!settleByTwin(store, { number, ...by, sha: twin.sha, landed: twin.landed, now })) return;
        store.journal(id, 'follow-up-settled', { task, item: number, by: { ...by, sha: twin.sha } }, now);
      } catch (error) {
        if (!(error instanceof WorkListError)) throw error;
        ctl.log(`follow-up #${number} of ${id}/${task} could not be settled: ${error.code}`);
      }
    });
  }
}

/** The words for a twin whose verified head is in its freshly read base, or null: not there, or the base could not be read. */
async function inBase(ctl, { sha, declaration }) {
  const { repository, baseBranch } = declaration.target;
  if (!SHA.test(sha ?? '') || !repository || resolveCheckout(ctl.store, ctl.config, repository)?.conflict) return null;
  const path = ctl.checkout(declaration)?.path;
  if (!path) return null;
  const base = (await ctl.fetchBase(path, baseBranch, repository)).sha;
  return SHA.test(base ?? '') && await gitA.isAncestorAsync({ git: ctl.cmd.git, path, ancestor: sha, descendant: base })
    ? `its verified head \`${sha}\` is in ${baseBranch} at \`${base}\`` : null;
}
