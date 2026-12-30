# Decisions

These decisions describe reusable product boundaries. Private authorizations and installation history are kept outside this repository.

## AW-001 - The delivery supervisor is the one external-write exception

For a registered campaign, the supervisor may create worktrees and task branches and record verified results. For a target repository published through GitHub, it may push a verified task branch, open a pull request and post issue comments there. For AIWorks's own repository with local main trusted ([AW-005](#aw-005---runtime-code-must-be-merged-declarations-remain-private)), it records results, reports and notes in the local work list and makes no GitHub write for them. Workers do not publish directly. The supervisor deploys or releases only under an AW-010 grant or, for a project without one, by that project's own publication instructions ([AW-018](#aw-018---merged-results-land-in-the-projects-own-folder)), never into its own live runtime, and never changes provider resources.

It merges only under the merge gate, and only when the owner opts in ([#138](https://github.com/example-org/aiworks/issues/138), owner decision 2026-10-14). The opt-in is `config.json` `merges.delegatedTo: "supervisor"` with an explicit list of repositories; it is off by default. It merges only when merging puts exactly the independently verified tree on the base branch, and only with a merge commit: never a squash, a rebase, a force-push, an admin bypass or a branch deletion. A GitHub pull request is merged by GitHub's merge call at the verified head. In AIWorks's own repository with local main trusted, the merge commit is made locally, with the trusted tip and the verified head as its parents and the verified tree as its tree; `main` moves to it only from the trusted tip, and the main ledger records it. When the trusted tip moved under the verified head and `merges.refresh` is set, that local merge commit carries instead exactly the merge result of the two that a passed refresh gate ran on, as GitHub's merge does after a refresh; anything else is an integration repair. The gate is in [the runbook](SUPERVISOR.md#merge-gate).

When the owner turns the backup on, the supervisor may push the trusted tip of local main to the configured GitHub branch, never with force; nothing waits on that push. Once, after the owner confirms the list in the dashboard, it may comment on and close the GitHub issues it imported into the local work list, each with a note naming its local item; it closes nothing else (owner decisions (e) and (f), 2026-10-16).

The supervisor may remove the worktrees of finished tasks and delete the local task branches that the trusted main already contains. It never deletes a remote branch, a worktree with uncommitted or untracked files, or run evidence ([AW-010](#aw-010---auto-release-is-a-separate-release-role-under-a-standing-per-project-grant) (l)).

Scope narrowed by AW-010 for the separate release role.

## AW-002 - Campaigns have no capacity limits by default

Campaigns may set explicit run, repair and retry limits. Provider availability, permissions and the no-progress guard still apply. AW-021 governs usage measurement.

**Amendment, owner decision 2026-11-06, for `maxRepairRounds` only.** Repair rounds per step default to 3. The effective `maxRepairRounds` is the declaration's number; or no limit when the declaration says `null` explicitly; else the project's Project settings `limits.maxRepairRounds` (0..5, or `null` for no limit); else 3. Reaching it never waits for the owner: the step is finished through [AW-017](#aw-017---aiworks-decides-and-finishes-without-the-owner), delivered with known defects or ended as not done with a follow-up item, on every path that counts repair rounds (verifier rejection, integration conflict, CI repair, owner-requested changes, publication repair). A step already at or past the limit when this takes effect finishes its open round first. Run (`maxWorkerRuns`) and retry (`maxRetriesPerTask`) limits stay unlimited unless declared.

## AW-003 - The operations dashboard is local only

Bind to loopback. Mutating requests require exact origin checks, CSRF protection, bounded input and current version, scope and authorization. Remote access needs a separately reviewed authentication design.

## AW-004 - The coordinator is read-only

The coordinator reads assigned repositories and reports plans and answers locally through the supervisor and dashboard. Planning creates no GitHub issue, pull request or comment. Each plan request retains its selected repository and is processed separately. It does not edit source, merge, deploy, change provider resources or register campaigns. Execution belongs to explicitly registered campaigns, whose publication stays in their declared target repository.

## AW-005 - Runtime code must be merged; declarations remain private

New execution and coordinator work require a runtime revision that is an ancestor of the trusted main. The trusted main is `origin/main`, unless the owner set `selfHosting.trustedMain: "local"` for AIWorks's own repository (owner decision 2026-10-16). Then it is the newest commit of the main ledger that is still on local `main`: a merge the merge gate made, the anchor recorded when local trust was switched on (equal to `origin/main` at that moment), or a commit the owner recorded through the dashboard's owner route. A commit on local `main` that none of these put there is not trusted until one does. An upgrade deploys the trusted main. Operator campaign files are local JSON data and are not committed. Explicit `start` reads and validates a private file; scope is immutable and amendments need a higher authorization version. Dashboard Resume uses the previously registered declaration with atomic version and authority checks. This supersedes any earlier requirement to commit declarations.

## AW-006 - No cross-machine dashboard view

One installation owns one state directory and its local services. Combined machine views are not part of the current access model.

## AW-007 - AIWorks is a standalone product

AIWorks owns its reusable supervisor, dashboard and worker-context runtime. Governance is an operator-supplied read-only directory conforming to the documented contract.

## AW-008 - Provider order is explicit in private campaign authority

A campaign may declare an ordered provider chain. Quota or unavailable-provider conditions can select another authorized provider. Permission denials, sandbox refusals and verification failures cannot. Changing providers follows the existing executor-handover and authorization rules.

## AW-009 - Public commits contain no installation data

Campaign declarations, actual project inventories, machine configuration, authorizations, credentials, logs and run artifacts are excluded. Examples and tests are synthetic. Publication must cover history and repository metadata as well as the current source tree; see [publication preparation](PUBLICATION.md).

## AW-010 - Auto Release is a separate release role under a standing per-project grant

Status: accepted by the owner on 2026-10-17 ([#33](https://github.com/example-org/aiworks/issues/33) item 1: "yes"; item 2: "do it easier. I don't want to watch after tokens now"). Recorded from [the Auto Release design, section 10.1](design/AUTO_RELEASE.md#101-proposed-aiworks-decision-aw-008), with the owner decisions (h) to (m) of [the plan, section 8](PROJECT_WORKSPACE_PLAN.md#8-owner-decisions-and-remaining-implementation-design-gates). It narrows the scope of AW-001; it does not replace it.

AW-001 stays: the supervisor that runs campaigns merges only under the merge gate, and deploys or releases nothing outside this decision.

A separate **release role** may deploy one result, merge it in a repository the merge gate does not cover, or apply it to a local target, only when all of these hold:

- the target project records a standing release authorization that names AIWorks, the destination, the change classes and an expiry of at most 90 days, and it is valid, unexpired and not revoked;
- an independent verifier accepted that exact revision;
- every eligibility check in [the Auto Release design, section 5](design/AUTO_RELEASE.md#5-eligibility-of-one-exact-verified-revision) passes on positive evidence;
- no `RELEASE-STOP` file exists and the project's mode is Auto Release.

The release role is deterministic code, not a model. Each release step runs in its own clean process, apart from every implementer, verifier and coordinator process.

- **(i) No release token.** A release uses the logins already on this computer: the operator's `gh` login for a merge, as the merge gate does, and the project's own `deploy`, `observe`, `check` and `rollback` commands with the access they already have. AIWorks creates, stores and renews no credential. The grant, checked in code before every step, limits a release to its repository and destination. An expired grant only returns the destination to Review only.
- **(j) The first canary.** A disposable rehearsal comes first. Then one grant for one owner project's production destination, `docs` and `tests` changes only, for 30 days. `app-code` needs a newer grant after those releases ran cleanly.
- **(k) One merge path per repository.** In a repository the merge gate covers, only the merge gate merges. A release there deploys the merge commit the gate recorded, after the tree check, and never makes a merge call of its own.
  For [opted-in external merges](SUPERVISOR.md#prs-merged-by-another-agent), the read-only reconciliation of a completed GitHub merge records a separate receipt for that exact tree. It authorizes no merge. Only work originating outside campaigns may use an independent private review in place of campaign operations. The same standing grant, full checks and rollback requirements apply.
- **(l) Cleanup after finished work.** The supervisor removes the worktrees of finished tasks and deletes the local task branches that the trusted main already contains. It never deletes a remote branch, a worktree with uncommitted or untracked files, or run evidence. Nothing is cleaned before this cleanup is built and switched on.
- **(m) AIWorks's own live runtime.** Upgrades stay manual, through the upgrade procedure in [the agent rules](../AGENTS.md#review-and-runtime-maintenance).

The release role never: releases a database migration, infrastructure or permission change, or anything adding recurring spend; releases to a destination or environment not in the grant; releases AIWorks into its own live runtime; repeats a step whose outcome is unknown. A failed rollback is an incident. Without a valid grant every project is in Review only, which is the behaviour of AW-001 alone.

## AW-011 - The next wave starts by itself under an owner-approved program record

Status: accepted by the owner on 2026-10-17 ([#153](https://github.com/example-org/aiworks/issues/153) option B: "stop asking me questions. just do it."). Recorded from the owner decision (n) of [the plan, section 8](PROJECT_WORKSPACE_PLAN.md#8-owner-decisions-and-remaining-implementation-design-gates), bounded by [lane PROG, section 6.8d](PROJECT_WORKSPACE_PLAN.md#68d-lane-prog---the-next-wave-starts-by-itself).

When a wave of work ends, AIWorks may register the next wave itself, without a session writing the declaration and without the owner running `start`. It does so only under all of these:

- The owner approved one private program record once. It is digest-bound and kept outside source Git, like every declaration (AW-005, AW-009). It names the repository and base branch, the plan file, the slices allowed and the slices excluded, the executor chain and the constraints every task carries. Its version only goes up; a newer version replaces it.
- The supervisor builds each wave's declaration from the plan on the trusted main by fixed rules, not by a model. The same plan revision and record always give the same declaration.
- It registers a wave only when every slice fits the record exactly and the runtime passes the merged-code check of AW-005. A wave never starts while an earlier wave of the program has unfinished tasks.
- Anything that does not fit is not registered. It becomes one Needs you item with the reason and the proposed declaration.
- Runbook-only slices, which change the live install, are never proposed.
- `revoked: true` in the record, or a `PROGRAM-STOP` file in the data directory, stops every new wave at once.

A wave registered this way is a registered campaign: campaign scope, the authorization version and independent verification of every task stay binding (AW-001, AW-004, AW-005). The program record grants no merge, release, deploy or provider power that AW-001 and AW-010 do not already grant.

Decided is not switched on. Lane PROG builds this switched off: `program.enabled` in `config.json` is absent or malformed means off. PROG5 switches it on with the owner's first program record, through the upgrade procedure.

## AW-012 - Local projects start from an owner approval in the dashboard

Owner decision 2026-10-16 ([#32](https://github.com/example-org/aiworks/issues/32), D4). The owner said: "This AIworks should work with no dependency on Github." The answer recorded on #32: approving a plan in the local dashboard admits exactly that plan, bound to its digest, with no signing key.

All campaign declarations remain private. Merged, reviewed executable code and explicit owner authority stay required for every project.

A campaign whose target is a connected local project (Local Git or plain folder) is registered when the owner approves its plan in the local dashboard. The supervisor checks each point below at registration and before every dispatch, and fails closed:

1. **Merged, reviewed, pinned code.** The supervisor runs from a reviewed revision, as [AW-005](#aw-005---runtime-code-must-be-merged-declarations-remain-private) says. Nothing in an approval or declaration is executed as code.
2. **Owner approval in the dashboard.** The approval record binds that exact plan by its digest. There is no signing key.
3. **From the owner, not from AIWorks.** The dashboard refuses an approval that comes from a process AIWorks started, and refuses when it cannot tell.
4. **Governed project.** The project has rules the owner confirmed in the dashboard, not revoked or expired, and the approval binds their digest. A project with GitHub can never use this path.
5. **Append-only ledger.** Each approval and revocation is appended to a local hash-chained ledger. A broken ledger stops new dispatches until the owner approves again.
6. **Same limits as every campaign.** For a local project the supervisor never merges or deploys ([AW-001](#aw-001---the-delivery-supervisor-is-the-one-external-write-exception)). Workers run on AIWorks's own copy of the project. A result is a verified local candidate; the owner's Apply, and since [AW-018](#aw-018---merged-results-land-in-the-projects-own-folder) AIWorks itself with a backup, writes it to the folder. Reports and blockers stay in this computer's records, and nothing for the project calls GitHub.
7. **Revocation.** Revoking or expiring the project's rules, or revoking the approval, stops new dispatches at the next check. Running operations finish and are recorded, as with a pause.

This changes where an owner approval may come from, for local projects only. It does not let unmerged code run, and it does not change the GitHub path. The design is [WORK_ENVELOPE.md section 8](design/WORK_ENVELOPE.md#8-decision-d4-local-admission-without-github).

## AW-013 - Planned files are a plan, not a stop

Owner decision 2026-10-19: "Agents should work to the plan, but if they need something else they do not stop; they do it, record it and explain why. Whoever accepts the work judges correctness, fitness and whether it works, and gives feedback: accept or send back for rework."

A task's `writes` (and an envelope's `writes`) are the planned files. They still decide which tasks may run side by side, as the scheduler reads them. A commit that also changes other files is no longer a boundary violation:

- The implementer changes the extra file the outcome needs and lists each one in its report with the reason. It does not stop to ask.
- The controller lists the changed files outside the plan in the verifier's packet. The verifier accepts each one only when the outcome needs it, the change is correct and minimal, and the report explains it; otherwise it rejects with a finding, which starts the usual repair round.
- Still a boundary violation, held for the owner: any secret-like path, and any path inside an envelope's `denyWrites`, wherever it lies.

Campaign scope otherwise stays binding: the outcome, the acceptance, the target repository and branch, the authorization version and independent verification (AW-001, AW-005).

## AW-014 - Waiting pull requests merge as one group after one gate run

Owner decision 2026-10-19: "When a merge queue builds up, merge them all. The checks were already run before publishing; check the combined result once after the cycle instead of turning every merge into a blocker."

Each pull request was verified on its own, on the base it started from. What lands on the base is the combination, so the combination is checked, once:

- With `merges.batch: true` (and `merges.refresh`, which names the gate command), two or more verified pull requests waiting for one base form a group. The supervisor builds their combined result locally, runs the gate once on that exact tree, then merges them on GitHub in the same order.
- Each merge happens only while the base is exactly the previous step of the checked chain, and its merge commit must carry the tree that step predicted. Otherwise the group stops.
- A pull request that conflicts stays out of the group. A failed gate ends the group, and its pull requests go one at a time as before (a moved base is gated alone, or repaired). The same group on the same base is never gated twice.

The merge gate's other rules stay: only listed repositories, only the exact verified heads, merge commits only, never a squash, rebase, force-push or branch deletion (AW-001).

Amended 2026-10-30 ([#39](https://github.com/example-org/aiworks/issues/39)): AIWorks's own repository with local main trusted groups its verified local reviews the same way. The base is trusted local main with nothing unrecorded on it. After the one gate run, each step is a local merge commit of exactly the previous step and the verified head, carrying exactly the tree that step predicted, and is recorded with its main ledger row, as a local merge is today. A refused step ends the group like a moved main does. A crash after main moved records that step once and continues the same group. Every local merge condition stays: acceptance (AW-015), requested changes, the authority checks and the exact verified heads.

## AW-015 - Acceptance controls merging when the owner chooses it

Owner decision 2026-10-21 ([#45](https://github.com/example-org/aiworks/issues/45)): each project has an acceptance mode, *automatic* (today's behaviour, the default) or *I accept results myself*. In the second mode the merge gate merges a verified head only after the owner has accepted exactly that checked version. Acceptance of an earlier head never counts.

- The mode is one more owner-set field of the versioned project settings (`acceptance`: `"automatic"` or `"owner"`), saved only by the owner under the existing settings rules: the caller check, the version the owner saw and a request id. A project that never set it is automatic, and merges exactly as before.
- In the owner's mode every merge path (one at a time, the refresh, the group merge of AW-014 and the local merges of AIWorks's own repository) merges only a head with a recorded acceptance of exactly that verified head and the report it was checked with. The newest settings are read at every check and again in the fenced write before a merge, so the rule holds after a restart. A waiting request for changes still holds the head.
- Switching to the owner's mode holds every unmerged head without acceptance; switching back lets the existing gate continue. Waiting versions are listed in Needs you with Accept and Request changes.

Acceptance still never merges by itself: the merge gate's other conditions and AW-001 stay. A project without GitHub is accepted by Apply, as before.

## AW-016 - Needs you holds only what the owner alone can decide

Amended by [AW-017](#aw-017---aiworks-decides-and-finishes-without-the-owner): AIWorks now answers every decision and finishes every stopped step itself, and Needs you counts only sign-in, credential and payment needs and AW-015 acceptance. The rows below that leave a decision, a stall or a result for the owner are superseded.

Owner decision 2026-10-29: AIWorks works for the owner, not the other way round. Needs you, its count and the Home headline hold only what changes the product and only the owner can answer. Everything else AIWorks settles inside the authority it already has, or lists apart as its own state, never counted.

| Situation | Who |
| --- | --- |
| An owner-reserved decision with a suggestion that the worker marked reversible | AIWorks answers with the suggestion at once and tells the owner, who can change it while the step is being made. At most once per step under one approval; any later decision on that step, and every stall at the repair limit, waits for the owner |
| A decision without a usable suggestion | The owner. Workers are told to give 2 to 4 options and a suggestion |
| A checked result waiting for acceptance; a merge left to someone else that stalled; an accepted result AIWorks may not merge; a failed rollback | The owner |
| A published result without an independent check on record | AIWorks checks it again by itself, once per version, within the approved plan, unless it was merged, closed or pushed by someone else; then it stays the owner's to plan again or leave |
| Work AIWorks has not looked at for a while; AIWorks stopped on this computer; a step stopped by failures, a missing tool or no AI worker for it; merge problems; results not recorded; an unknown release outcome; unreadable messages | AIWorks's own state: listed apart with what it does next, not counted |
| Changes the owner requested on paused or cancelled work | Settled when they are requested: the request offers to resume. Not listed afterwards |

The dashboard computes this as one owner-action set on the server (owner.mjs `attention`). Needs you, its count, the sidebar badge, Home, each project's row, sentence and Overview, and the results offered for review all come from that set, so no screen can claim the owner is needed when Needs you does not list it. Work that does not move by itself (a stopped step, a paused result, changes waiting for Resume) is listed apart, not counted and not shown as something AIWorks is handling. A result of paused or stopped work is never offered for acceptance. Where the owner's role is stated, merging follows each project's own rule: AIWorks merges only where its merge gate is on.

A decision answered by AIWorks keeps its question, options and reason in the record. Answering it never widens the packet (decisions.mjs). A decision is only answered automatically when the worker said the suggestion changes nothing outside the step's own work and can be undone in a later round: no spending, credentials, deleted data, publishing or access changes. The owner still accepts the result as before.

## AW-017 - AIWorks decides and finishes without the owner

Owner decision 2026-10-30, in the owner's words (translated): "AIWorks decides and finishes everything without the owner." AIWorks answers every decision itself, with the suggestion when there is one; workers never stop for the owner. A stalled or stopped step never waits for the owner: AIWorks delivers it or ends it, records a follow-up and lets the work finish.

| Situation | What AIWorks does |
| --- | --- |
| A worker stopped a step for a decision with a suggestion the worker marked reversible, or that names a safe option | Answers it as an owner answer: same authority, never a wider packet. With the suggestion when it is marked reversible (nothing published, disclosed or spent); otherwise with the option the worker named as safe, the one that publishes and discloses nothing new. The record keeps the question, options and reason, and the owner can change the answer later |
| A worker stopped a step for a decision whose suggestion is not marked reversible and that names no safe option (for example a disclosure the project's rules reserve to the owner) | Never guesses the publishing option: sends the step back once to mark it, then ends it as not done and records a follow-up if it comes back unmarked |
| A worker stopped a step for a decision without options or a suggestion | Sends it back once to decide within the packet |
| A step stopped at the repair limit ([AW-002](#aw-002---campaigns-have-no-capacity-limits-by-default): 3 unless the declaration or Project settings say otherwise) whose last head passed the full check, with only the verifier's findings open | Delivers it as it is through the normal publication and merge path, with the findings recorded as known defects. It is never shown or counted as passed |
| Any other stalled or stopped step, a second decision without a suggestion, or a step past the limit of automatic answers | Ends it as not done, with the steps that depend on it. Nothing of it is merged |
| Either of the last two | Records a follow-up item in the work list and lets the campaign continue and finish |
| The independent verifier finds a defect in the product outside the task's write scope | Records it once as a linked, deduplicated work item for separate planning ([Product defects outside the task's scope](SUPERVISOR.md#product-defects-outside-the-tasks-scope)). The task's own verdict, scope and authority are unchanged |

- A cancelled campaign is not a step AIWorks gave up on: its steps that are not done end as cancelled, without follow-up items.
- Automatic answers and send-backs on one step stop after the no-progress limit (four); the step is then finished. No answer starts unbounded paid runs.
- Needs you lists only what needs the owner's own sign-in, credential or payment (a provider login, more runs or cost than approved), as information, and the checked versions the owner chose to accept themselves ([AW-015](#aw-015---acceptance-controls-merging-when-the-owner-chooses-it), off by default). Everything else is listed apart, not counted.
- What stays: exact-head independent verification, secret filtering, containment, run limits and idempotence. A head that failed the full check is never merged. Releases happen only where an [AW-010](#aw-010---auto-release-is-a-separate-release-role-under-a-standing-per-project-grant) grant exists or, since [AW-018](#aw-018---merged-results-land-in-the-projects-own-folder), by a project's own publication instructions, and only for results that passed their check. A project without GitHub has no merge path, so its stopped step ends as not done; only a checked result reaches its folder ([AW-018](#aw-018---merged-results-land-in-the-projects-own-folder)).

The owner can still answer a decision first, accept or request changes, pause and cancel. The runbook section is [No step waits for the owner](SUPERVISOR.md#no-step-waits-for-the-owner).

## AW-018 - Merged results land in the project's own folder

Owner decision 2026-10-30 ([#39](https://github.com/example-org/aiworks/issues/39)), in the owner's words (translated): "Merged results land in the project's own folder." A checked and merged result is not finished while the owner's folder still holds the old files. AIWorks brings the folder up to date itself, and never over the owner's own work.

| Project | What AIWorks does |
| --- | --- |
| GitHub project | After a merge AIWorks recorded, it fast-forwards the base branch in the project's configured folder (`config.json` `repositories` path, or the connected project's folder) to the merged base. Only while that branch is checked out there, with no uncommitted changes and no commits of the owner's own; no hook of the folder runs. Otherwise the folder is left as it is, the reason is recorded, and the next merge tries again |
| Local Git or plain folder project | It applies each checked result to the folder by itself, once, with the same rescan, backup and adapters as the owner's Apply (`local-git-apply`, `local-folder-apply`). A file the owner changed since the work started is never written over: the apply is refused and nothing is written. Undo apply stays available, and the owner can still press Apply |

- Never AIWorks's own live runtime checkout or data directory, and never AIWorks's own repository: its main moves through the local merge gate only.
- A project whose owner accepts results themselves ([AW-015](#aw-015---acceptance-controls-merging-when-the-owner-chooses-it)) still applies by the owner's Apply.
- Every update, and every folder left as it is, is recorded in the journal and shown on the project as information, not counted in Needs you.
- No release grant is used or needed: this writes no deployment and creates no release record ([AW-010](#aw-010---auto-release-is-a-separate-release-role-under-a-standing-per-project-grant) is unchanged). The merge gate and its conditions stay exactly as they are.

This amends [AW-012](#aw-012---local-projects-start-from-an-owner-approval-in-the-dashboard) point 6 and the last point of [AW-017](#aw-017---aiworks-decides-and-finishes-without-the-owner): the owner's Apply is no longer the only way a checked local result reaches the folder. The runbook section is [Project folder](SUPERVISOR.md#project-folder).

**Publishing by the project's own instructions** (owner decision 2026-10-30, [#39](https://github.com/example-org/aiworks/issues/39)). A project needs no separate grant record: its publication instructions are the grant. A project with a registered AW-010 grant is released by it as before. For any other GitHub project, after its checked result was merged, the release role finds the instructions in the project at the merged revision (`PUBLISHING.md`, `DEPLOY.md`, `RELEASE.md`, or a Publish, Deploy or Release section of `AGENTS.md` or `README.md`, and the package scripts they name). It follows them in a clean checkout of exactly that revision, with only the logins already on this computer. It records what it published, the live revision when the instructions show how, and the check result. On a failed check it rolls back when the instructions say how. Any outcome other than a passed publication creates a follow-up item, and nothing waits for the owner. A project without instructions it can follow is skipped, with the reason shown once.

- What stays from AW-010: the release role is deterministic code, not a model. It runs only the commands the instructions name, and only the kinds the runbook lists. One release per project at a time. A step whose outcome is unknown is never repeated. AIWorks is never published into its own live runtime. No credential or account is created, and `release.enabled` stays the operator's switch.
- A result whose own change alters the publishing steps is not published by itself: a worker cannot write its own grant.

The runbook section is [Publishing by the project's instructions](SUPERVISOR.md#publishing-by-the-projects-instructions).

## AW-019 - A publication-text repair retains the exact accepted code verdict

A privacy refusal of generated publication text does not require a second code implementation or full gate when
its commit and base are unchanged. A read-only worker corrects the report and a separate independent verifier
checks the new report digest and faithful wording. A refusal confined to verifier text goes directly to that text
verification. The original accepted code verdict, its criteria and gate evidence remain identifiable separately;
a text verdict cannot claim a new code check.

Reuse requires the original settled verifier operation, clean exact-head gate, original report digest, task base,
immutable outcome digest, campaign scope and authorization version, and packet authority. Recheck that proof and
the current base before every text dispatch and publication. A changed head, base, authority or report, missing
proof, non-text failure, report deliverable, known-defect delivery or base-explained red gate uses the normal
independent verification path. Existing privacy guards, session fences, retry limits and run limits remain
binding. Private reports and proof records remain in private run evidence and the store. See
[publication safety](SUPERVISOR.md#3-lifecycle-of-one-task).

## AW-020 - A red test stays red: no list of tolerated failures

Issue #69 asked whether repositories may declare environment-sensitive tests whose failure still counts as an
accepted gate. They may not. A full gate passes only when every test file passes. A file that fails is run once more
on its own after every tier has finished (`scripts/run-tests.mjs`, `scripts/lib/test-retry.mjs`), and the gate passes
only when each retried file passes alone; the summary names every retry, and the test result cache records such a
file as failed. A file that cannot pass within the runner's per-file limit is made faster or split into smaller files;
it is never exempted, and the limit is not raised to hide a slow file. A failure that reproduces alone is diagnosed
before any repair (the failure-review rule of aiworks#57 and #67): a product defect is fixed, a test that waits less
than the work it starts needs takes the deadline its siblings use, and anything still unexplained stays a red gate with
a recorded follow-up. No repository setting, verifier verdict or report turns a red file green.

## AW-021 - Measure model usage in tokens

Accepted by the owner on 2026-11-14. AIWorks records AI usage in tokens only. Prices, currency amounts, estimated charges and monetary admission limits are retired. This decision supersedes monetary accounting in earlier designs, declarations and settings.

Every finished operation contributes its provider-reported usage once, including failed attempts that returned counters. Separate executor, model, routing tier, effective reasoning effort and role. Prefer per-model counters when a provider reports several models. Record missing identity or counters as unknown. An explicit zero is a measurement. Preserve input, output, cache reads, cache writes and reasoning where available. Use the provider total or calculate a total only where its rules and counters allow it. Display coverage with partial sums.

Use the same receipts for the step, campaign, project, installation and CLI reports. Older immutable records remain readable. Never convert past prices to tokens. Token measurement adds no admission limit. Existing run, retry, repair and provider-quota controls still apply.

## AW-022 - A full stall on AI worker availability alerts the owner, and preferences order new campaigns

Accepted by the owner on 2026-11-15. A usage limit, a failed login or a host failure on one AI worker still waits silently while another authorized worker can take the work. When every worker a campaign may use is waiting and its waiting work cannot start for an hour or more in all, AIWorks records one B4 "External wait" alert. The alert holds no task. It closes when a worker is free again, and the next full stall is a new episode with its own alert. The alert rules send B4 by default; the owner can mute the class in Settings › Alerts. This narrows the provider-limit exception of the owner-intervention contract for this installation's product: shorter or partial waits stay silent.

Stored model preferences (`account set-preference`, Settings) order the AI workers of a campaign AIWorks declares from then on, among the workers that campaign is authorized to use. A registered declaration is never rewritten: its authorized order, models and effort stay as declared.

## AW-023 - Several campaign API tokens, one per project, are active at once

Accepted by the owner on 2026-11-17. The external campaign API may have several bearer tokens active at the same time, one per registered project, so separate external callers work in parallel. `config.json` `campaignApi` lists them as `tokenRefs`; the single `tokenRef` of earlier installations is still accepted unchanged. Every request is scoped to the project of the one token that authenticated it: a project's token never registers, amends or reads another project's campaign. Issuing or rotating one project's token never changes or switches off another's. Issuing a project's token switches off any configured reference not tied to a project, which would reach every repository, and a switched-off API comes back with that project's token alone. A value held under more than one reference authenticates nothing. All references resolve from one configured credential store, and config.json still holds references only, never values.

## AW-024 - AGY may take every worker role, behind a switch

Accepted by the owner on 2026-11-19. AGY (`agy-cli`) is no longer limited to web acceptance: with `config.json` `"agy": { "codeRoles": true }` it may take ordinary tasks. The switch is off by default, and with it off every refusal, route and digest is exactly as before. Web acceptance is unchanged; web build tasks and the coordinator stay Claude-only, and AGY keeps its single login (no CAAM rotation).

Narrowed on 2026-11-21, before the switch was first used, after an independent review and a probe of agy 1.5.9 on Windows; a second review re-confirmed the sandbox denial on agy 1.5.14. On Windows an agy command rule matches only an exact command line, so no rule can deny `git push`, `gh pr merge` or a deploy script in all their forms. The only thing that contains an agy command is its terminal sandbox, which has no network and keeps `.git` read-only, so no commit can be made inside it. AGY therefore takes **report tasks only**, in both roles: planning steps (including PLAN and ACCEPT), report tasks and their verification. A commit task, to implement or to verify, stays with the other providers.

A code run works in the task worktree with a run-local profile home, no MCP server and auto-update off (every AGY run, browser mode included, keeps auto-update off). Every command runs in agy's sandbox: `toolPermission` is `proceed-in-sandbox`, and there is no command allow rule, because one would also approve leaving the sandbox. A request to leave it needs an approval that print mode refuses, and the result reports it. File reads are allowed; file writes, URL reading, browser navigation and MCP are denied. The sandbox is the lock; the after-the-fact audit is a second check. It holds the task for the owner as a boundary violation for any of these: a tool outside the code allowlist, a write, an MCP call, a refused sandbox exit, a permission mode other than `proceed-in-sandbox`, or a command line whose text names a publication, merge, deploy, remote-shell, history-writing or Git alias command (`agy.mjs` `DENIED_COMMANDS`). It reads only the command text and does not promise to catch every form: a command assembled at run time, or one it does not recognise, escapes it, and the sandbox still holds then. To keep its time linear it reads a bounded number of words after each command name; a line that goes past one of those bounds, a command line over 64 KiB, or command text past 4 MiB in one run, is a violation too, because the audit could not read all of it. AGY loads project extensions (hooks, plugins, rules, agents, sidecars, skills, workflows) from a `.agents`, `.agent`, `_agents` or `_agent` folder; on 1.5.14 such hooks ran outside the sandbox and never appeared in the event log. A checkout with any of these folders, with any content or none, in its own directory or any directory above it up to the filesystem root (the main checkout above a linked worktree included), is not given to AGY in code mode. That refusal holds AGY off the one task whose checkout it is: the task goes to the next provider, and AGY is not put on hold for the campaign's other tasks. It lasts until the campaign is rechecked, and the routing receipt records it. When no other provider can take the task, the campaign stops with that refusal as its cause, and removing the folder is the fix. Code mode needs no Chrome. With adaptive planning on, a code run gets its stage's schema and keeps its amendment, uncovered items and follow-ups.

## AW-025 - A TEST transfer may be accepted on the program's own comparison

Accepted by the owner on 2026-12-13. A transfer to a test server may finish without the second AI worker when the deploy tool itself took a fresh export of the target after the last import and it equals the source. The task asks for it, the operator switches it on in `config.json` (`readbackReview`, off by default), and a person still accepts the change on the test server. A transfer that can reach production always keeps the independent verifier. The rules are in SUPERVISOR.md ("Transfer accepted on the comparison").

## AW-026 - A required test host's receipt replaces the local gate as proof for its repository

Issue #61. Some repositories' tests must run on one particular test computer (its toolchain, hardware or network), not on the AIWorks computer. An installation says so in `config.json`: `checkServices[].projects["owner/repo"].required: true`. For that repository the full check of a head, and of a refreshed merge result, is the required test host's pass receipt of exactly that commit and tree, never the local gate.

- One required host per repository, and only a service with `sources` true or `"full"` (a refreshed merge commit is never on origin, so it goes as a bundle).
- Fail closed: an entry that marks a repository as required keeps it required when the entry cannot be used (switched off, malformed, or shared with another entry requiring the same repository). The local gate never stands in; that repository's steps wait for a host that cannot answer and end as not done after the bound, and `serve` logs a warning at start.
- The device's identity is the configured service name plus its pinned CA certificate: a receipt counts only when it names that service and the digest of the service's address and CA file. Give each test host its own CA, so no other computer with a certificate from the same CA can answer for it.
- Receipts come only from the supervisor's own check-service caller, using services read from the controller's own `config.json`, recorded in the store's journal. No worker file, worker environment or verifier claim can be one.
- A receipt counts as a pass only when it names the required service and origin, the mapped project and profile, the requested commit checked out as that commit, the tree to be proved, a `passed` state with exit code 0, and a counted step whose argv ends in the full gate words. A counted test failure is a failed check. Anything else (no answer, an environment failure, another service, commit, tree or command) is no answer.
- The verifier of such a repository does not run the full gate, and the host's full gate, not its own, decides test tallies. Its acceptance is held, with no new worker run, until the receipt: a pass becomes the verification's gate; a counted failure turns the acceptance into a rejection of the head with the host's one-line summary as a blocking finding, so the implementer repairs it and no further verifier runs on that head; no answer keeps it waiting.
- A refreshed merge is asked of the host instead of a local gate; a pass merges, a failure goes to the integration repair, no answer waits. While it waits, that repository's merge queue waits too, at most for the bound. The merge gate never merges a tree of such a repository without the host's pass of exactly that tree: a verified head without one (verified before the host was required, or before its address or CA changed) is asked of the host by the merge gate itself; a counted failure sends the step back to repair. Group merge and base compare are off there.
- The host is asked again only after an answer that did not count, with a pause of 5 minutes doubling up to 60 minutes, so a wait cannot flood it with jobs.
- Nothing waits for ever ([AW-017](#aw-017---aiworks-decides-and-finishes-without-the-owner)): each step's own wait (one verify operation, one merge of a head, one refresh) lasts at most 24 hours, then the step ends as not done with a follow-up item.
- Limits: a brokered verification (code broker) still runs the configured full local gate as evidence for its model, which proves nothing here; implementers still run the tests their change can reach locally; and a step the verifier keeps rejecting cannot be delivered with known defects in such a repository, since that needs a passed full check, so it ends as not done.

Everything else stays: exact-head independent verification, AW-020 (a red test stays red), run limits and idempotence. A repository without a required host keeps the local gate, and its check-service results stay information. The rules are in [check services](guides/check-services.md#required-test-host) and the code in `src/supervisor/host-receipt.mjs`.

## AW-027 - The farm reports its own outages, heals what it can, and starts development first

Decided by the owner on 2026-12-23, after two outages nobody was told about: from 7 to 11 December the supervisor stood for 90 hours behind a `STOP` file that a failed deploy had left, and from 18 to 20 December the AI usage limit was exhausted while the supervisor retried every half hour. Requests waited both times and the owner learned of it days later. The owner's words: failures heal themselves; the owner learns of a stopped farm or an exhausted limit within the hour; when capacity is short, development and transfers go first.

- **The farm watch.** A scheduled task of its own (`AIWorks Watch`, every 10 minutes) checks the farm from outside the supervisor and sends the owner one alert through the existing alert transport when one of these has lasted its threshold: the supervisor is stopped (the `STOP` file, or no controller holds the campaigns) for 30 minutes; the supervisor's store has not opened for 30 minutes; the watch's own check has failed for 30 minutes although the store opens; a rebuild was left unfinished with campaigns still paused for 30 minutes; tasks have waited for 20 minutes for an AI worker whose runs for them ended on its usage limit, with no run of it started since succeeding; or nothing has started or finished for 90 minutes although work is ready. It reminds every 6 hours and sends one message when it is over, saying how long it lasted; an episode ends on proof only, so a check that could not judge it (the store did not open) is never taken for a recovery. It is not in the supervisor, which cannot report its own stop, and not in the dashboard, which a deploy stops together with the supervisor. A normal rebuild stops the farm for minutes and sends nothing. The alert for one campaign's stalled AI workers ([AW-022](#aw-022---a-full-stall-on-ai-worker-availability-alerts-the-owner-and-preferences-order-new-campaigns)) stays as it is.
- **A failed deploy restores what ran before.** `npm run rebuild` and `deploy.ps1` no longer leave the tasks disabled and `STOP` in place when a step fails: the previous commit is installed again when the install had begun, the tasks are started, the campaigns the rebuild paused are resumed, and the error says what failed and what was restored. Only a restore that fails too can leave the farm stopped: the error says what state it left, the same command continues from that state, and the watch tells the owner. A farm that somebody stopped on purpose stays stopped: the rebuild never removes a `STOP` file it did not write, starts nothing under it, and never starts a runtime it knows to be half replaced.
- **A failed read of outside context rechecks by itself.** A task blocked because its read-only context could not be read from GitHub is retried by the supervisor after 15 minutes, 1 hour and 4 hours, at no worker run, and released when the read works. The owner is alerted only when all three failed, and the alert says what was tried. Before this, such a blocker never rechecked and reminded the owner daily.
- **Development and transfers first.** Inside a project the scheduler offers development and transfers before rechecks, and rechecks before analyses and live checks, by task id. Which project is served next is decided as before. A deferred step that waited more than 4 hours is not starved: its project gives such steps at least one start in four.

What does not change: nothing here spends a worker run, merges, deploys or changes a campaign's authority; the watch only reads the store; the alert rules, quiet hours and the `ownerIntervention.deliver` switch apply to its messages as to every other; and no message names money ([AW-021](#aw-021---measure-model-usage-in-tokens)). The watch runs on the same computer: it cannot report that the computer itself is off. The rules are in [SUPERVISOR.md](SUPERVISOR.md#farm-watch) and [ADAPTIVE_SCHEDULER.md](design/ADAPTIVE_SCHEDULER.md); the code is `src/supervisor/farm-watch.mjs`, `rebuild.mjs` (restore), `controller.mjs` (selfRechecks) and `scheduler.mjs` (orderCandidates).

## AW-028 - Outbound project controls are opt-in

AW-003 keeps the dashboard local. The separate connector trusts only the operator-approved HTTPS origin to authenticate users and enforce ownership and project grants. It proves possession of a per-pairing Ed25519 key over WSS. An origin compromise can impersonate a locally allowed person within the allowed commands. The operator must therefore enable each person and command per project on the farm. All defaults are closed.

Only pause and resume are supported. Each action binds the local project to the versions in the last snapshot and passes through the dashboard's transactional scope checks. Resume also requires the trusted main and a recorded pause by this pairing. A durable local intent and the supervisor's request receipt prevent replay after a crash. Permission changes serialize with execution. No remote command can grant rights, attach projects, start the connector or change configuration. See [setup](setup/PORTAL.md).
