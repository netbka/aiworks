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
// A checkout whose base could not be read is left alone for this many integrationPollMs.
const FAILED_READ_PASSES = 10;
// Per controller, in memory only: when its last pass ran, and until when each checkout with a failed base read is left alone.
const memory = new WeakMap();

/**
 * One pass, at most once per integrationPollMs, over the open not-done follow-ups of every campaign, cancelled ones
 * included. The base is read only for a commit twin without a merge record: exact ancestry of its verified head, as a merge
 * by hand leaves it (a squash or rebase merge is not recognised). Not run by unmerged runtime code (AW-005).
 * The tick waits for these reads, so they are bounded together (readBases): each base is read once, before any item is
 * decided, and an item whose base could not be read stays open.
 */
export async function settleTwinsPass(ctl) {
  const { store } = ctl;
  if (!memory.has(ctl)) memory.set(ctl, { checkedAt: -Infinity, failedUntil: new Map() });
  const state = memory.get(ctl);
  if (ctl.unmergedRevision() || state.checkedAt + ctl.config.integrationPollMs > ctl.now()) return;
  state.checkedAt = ctl.now();
  const open = openNotDoneItems(store).map((row) => ({ ...row, twins: doneTwins(store, row.number) }));
  const bases = await readBases(ctl, state, open.filter(({ twins }) => !twins.some((row) => row.landed)).flatMap(({ twins }) => twins));
  for (const { number, campaign_id: id, task_id: task, twins } of open) {
    let twin = twins.find((row) => row.landed) ?? null;
    for (const row of twin ? [] : twins) {
      const landed = await inBase(ctl, bases, row);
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

/** Where a twin's base is read, or null when it has none to read. */
function baseOf(ctl, { sha, declaration }) {
  const { repository, baseBranch: branch } = declaration.target;
  if (!SHA.test(sha ?? '') || !repository || resolveCheckout(ctl.store, ctl.config, repository)?.conflict) return null;
  const path = ctl.checkout(declaration)?.path;
  return path ? { key: JSON.stringify([path, branch]), path, branch, repository } : null;
}

/**
 * The bases of these twins as { key: sha }, each read once. Checkouts are read side by side and one checkout's bases one
 * after the other until a read fails, so without a network the whole pass waits for one bounded read (config baseReadMs),
 * however many twins and repositories there are. A checkout that failed is then left alone for FAILED_READ_PASSES.
 */
async function readBases(ctl, { failedUntil }, twins) {
  const checkouts = new Map(), bases = new Map();
  for (const base of twins.map((row) => baseOf(ctl, row))) {
    if (!base || (failedUntil.get(base.path) ?? -Infinity) > ctl.now()) continue;
    if (!checkouts.has(base.path)) checkouts.set(base.path, new Map());
    checkouts.get(base.path).set(base.key, base);
  }
  await Promise.all([...checkouts].map(async ([path, wanted]) => {
    failedUntil.delete(path);
    for (const { key, branch, repository } of wanted.values()) {
      const read = await ctl.fetchBase(path, branch, repository);
      if (!SHA.test(read.sha ?? '')) { failedUntil.set(path, ctl.now() + FAILED_READ_PASSES * ctl.config.integrationPollMs); return; }
      bases.set(key, read.sha);
    }
  }));
  return bases;
}

/** The words for a twin whose verified head is in its base as read by this pass, or null: not there, or it was not read. */
async function inBase(ctl, bases, twin) {
  const at = baseOf(ctl, twin), base = at && bases.get(at.key);
  return base && await gitA.isAncestorAsync({ git: ctl.cmd.git, path: at.path, ancestor: twin.sha, descendant: base })
    ? `its verified head \`${twin.sha}\` is in ${at.branch} at \`${base}\`` : null;
}
