# Agent rules
 
<!-- owner-policy-2026-11-02:start -->
## Owner directive - 2 November 2026

This explicit owner directive supersedes older project, inherited governance and memory instructions on the following points.

- **No GitHub Actions.** Do not create, enable, dispatch or rerun GitHub Actions workflows, including free or self-hosted runners. Build, test and verify locally. Do not weaken required checks or branch protection or fabricate passing results.
- **No Actions pre-publication gate.** The former requirement to read Actions permissions and obtain `enabled: false` before publishing issues, comments, pushes, pull requests or merges is removed. Missing access to that setting is not a publication blocker. This does not permit using Actions.
- **Agent-owned checks and acceptance.** Agents perform all available checks, review, independent agent verification where required, acceptance and follow-through themselves. Do not make the owner the default tester, reviewer or approver.
- **No confirmation requests.** Carry out the authorized task without asking the owner to confirm, approve, review or say "continue". Personal owner review is required only when the owner explicitly requests it in the current task. Resolve technical choices from evidence and existing authority.
- **Evidence remains mandatory.** Record actual checks and results. Never mark an unavailable or unperformed check as passed or owner-verified. If access, credentials, hardware or a test environment is unavailable, record the concrete blocker and continue independent work; do not invent an owner-approval gate.
- This directive does not expand the task's substantive scope, authorize unrelated destructive actions, disclose secrets, or override higher-priority platform security requirements. Preserve unrelated work and project-specific technical constraints.

Authority: the owner's explicit instruction in the 2 November 2026 Codex session to remove the Actions-verification rule, retain the Actions ban, and make agents responsible for checks and acceptance across the owner's projects.
<!-- owner-policy-2026-11-02:end -->

<!-- owner-test-placement-2027-01-02:start -->
## Where tests run - owner rule, 2 January 2027

Run each test in the first environment that can run it:

1. **Cloud:** ChatGPT cloud (Codex) or Claude cloud (Claude Code on the web).
2. **The operator's private test host**, when one is configured.
3. **The local computer**, only when neither of the above can run it.

- Only the place changes. Do not add, drop, widen or weaken tests because of this rule.
- Not every test can run remotely, but set the project up so that as many as possible run in the cloud: environment settings, setup scripts, network access and the test access and sign-in they need. Do not change the testing tools those environments provide.
- If it is not known which of the project's tests work in the cloud, open an issue in the project, try them there, apply the settings, and record which tests run where and why the rest cannot.
- Project limits on real data, production secrets, browsers and devices still apply. "Locally" in older rules means outside GitHub Actions, which stay banned.
- Report where each run went, the exact commit and the actual result. A refused, queued or unfinished run is not a pass.
<!-- owner-test-placement-2027-01-02:end -->

AIWorks is a local AI delivery supervisor, coordinator, dashboard and worker-context runtime. Read [README.md](README.md), [the product constitution](docs/PRODUCT_CONSTITUTION.md) and [the supervisor runbook](docs/SUPERVISOR.md).

## Public source and private installation data

This repository contains reusable code, documentation and synthetic test fixtures only. Campaign declarations are private operator data. Keep all installation-specific data under ignored `.local/`: campaigns, project registries, governance, approvals, settings and evidence. Legacy ignored paths are compatibility locations only; new installation data goes in `.local/`. Never commit campaigns, authorization records, actual project registries, machine configuration, run artifacts, logs, credentials or deployment evidence. Documentation and tests must use fictional repositories and example paths. Do not name an operator's other projects or hosts.

Project governance comes from a separately configured read-only governance directory. Read its applicable rules for an assigned task; never copy its private contents into this repository.

When `.local/external-test-mode.md` is present, an agent may also submit a test run as that file describes. The submission is information. Local checks, publication and merge continue if that service is down, rejects the job, or leaves it queued. When that file's watch record has a finished answer, quote it in the report. A missing file changes nothing.

## Authorized work

Development builds and tests for AIWorks and every project it manages run outside GitHub Actions, in the order set by the owner rule above. Do not create, enable, dispatch or rerun GitHub Actions, including free or self-hosted runners. Do not use paid GitHub features or incur GitHub charges: no Codespaces, paid runners, billable Packages or Git LFS storage/bandwidth, paid marketplace services, paid add-ons or GitHub plan upgrades. Do not upload packages or LFS objects, provision GitHub resources or change billing. AI usage is allowed in any billing mode, including subscriptions and metered APIs; this rule imposes no new AI spending restriction. Existing campaign authority, worker-run limits and security controls still apply. AIWorks measures model usage in tokens (AW-021). AIWorks does not read the repository Actions setting before publication and never waits on it; the ban is on using Actions, so it refuses to push, open a pull request or merge a change that adds or edits a file under `.github/workflows`. Workflow files already in the base do not block. Keep required checks and branch protection intact.

Agents may change AIWorks code, scripts, schemas, tests and documentation. An operator may explicitly register a local campaign under existing owner authority. The supervisor may also register the next wave itself, but only under an owner-approved program record and only when every slice fits it exactly ([AW-011](docs/DECISIONS.md#aw-011---the-next-wave-starts-by-itself-under-an-owner-approved-program-record)); this is built switched off until PROG5. Registration never requires publishing its declaration. Runtime code must be merged before it starts new work; campaign scope, authorization version and independent verification remain binding.

The supervisor may create isolated worktrees and campaign branches only in a registered campaign's target repository. Where that repository publishes through GitHub it may open pull requests and post issue comments there; for AIWorks's own repository with local main trusted it records them in the local work list instead (AW-001). It merges only under the merge gate, when the owner opts in for that repository (AW-001, [the runbook](docs/SUPERVISOR.md#merge-gate)); it never squashes, rebases, force-pushes or bypasses branch protection. It may remove the worktrees of finished tasks and delete the local task branches the trusted main contains; it never deletes a remote branch, a worktree with changes or run evidence. It deploys or releases only under an AW-010 grant or, for a project without one, by that project's own publication instructions (AW-018), never into its own live runtime, and never changes provider resources.

Do not change another project from work here, mutate the governance directory, restart production, create provider resources, read secret files, expose secret values, widen execution grants or weaken security controls without explicit operator authorization.

## Owner intervention

AIWorks decides and finishes without the owner ([AW-017](docs/DECISIONS.md#aw-017---aiworks-decides-and-finishes-without-the-owner)). Workers never stop for the owner: decide routine and implementation choices within the packet, and when a choice truly stays open, return it with 2 to 4 options and a suggestion, which AIWorks takes. A stalled or stopped step is delivered with its known defects or ended as not done, with a follow-up item; it never waits. Only the owner's own sign-in, credentials and payment are the owner's, and they are reported as information. Destructive actions that lack authorization are still not taken: end the step or record what is missing instead. Prove the concrete failing step and continue independent authorized work. Never introduce a new owner-dependent blocking gate without authorization.

## Review and runtime maintenance

Changes to `src/supervisor` need independent approval of the exact head commit before merge. Agents may delegate that review to a separate agent and resolve its findings as part of authorized work without asking the owner again. The reviewer must approve the final exact head after any revisions. A green test run alone is insufficient. Preparing a branch does not upgrade the running system.

For an upgrade or relocation, record unfinished campaign status, pause admissions, drain open operations, stop the services and verify they exited. Preserve registered declarations, task outcomes, authority and scope digests, worker-run limits, retry timers and historical evidence. Deploy the exact reviewed revision of the trusted main: `git rev-parse origin/main`, or `node src/supervisor/cli.mjs trusted-main` when AIWorks trusts local main (AW-005), then resume existing campaigns with their identical private declarations. Compare status afterward. Coordinate with any other session maintaining the runtime.

Never name a target branch `campaign/<campaignId>`: task branches use `campaign/<campaignId>/<taskId>`, which cannot coexist with that prefix branch.

## Evidence and secrets

Distinguish observed code, verified runtime behaviour, planned design and unknown state. A merged change is not evidence of a deployment. Keep installation status and private evidence outside the public tree. AIWorks's own findings, owner decisions and review reports live in the local work list once it is on; GitHub issues are then a historical record. Credentials belong in an operator-managed secret store; configuration holds executable paths and repository paths, never secret values.

## Validation

Run `npm install` once, then `npm run check` after changes to code, schemas, fixtures or documentation. The checks use synthetic campaigns and governance fixtures, never private operator campaigns. While you work, `npm run test:affected` runs only the test files your changes can reach; it is not the gate. Review the staged file list and run the public-scope check before committing.

Write a test only when it protects product-critical behaviour: something that, if it broke, would lose or corrupt the owner's data, leak a secret or private data, run, publish, merge or deploy work that was not authorized and verified, repeat an irreversible action after a crash, run paid worker runs without bound, let a worker escape its containment, or stop the core loop (declare, implement, verify the exact head, publish, merge). One test per such behaviour, at the lowest layer that shows it. Do not write tests for wording, layout, display, reporting, documentation, tooling or convenience behaviour, and never pin prose, source text or line numbers. A feature that is switched off gets its critical tests in the change that switches it on; earlier tests are in git history. A test that does not meet this rule may be removed.

## Agent leftovers

After manual agent work, run `npm run cleanup:agents` (dry run) and then `npm run cleanup:agents -- --apply`. It removes merged `worktree-agent-*` branches, clean worktrees of merged branches under `.claude/worktrees` and `.worktrees` together with those local branches, orphan folders there that hold only `node_modules` or logs, and root `gate*.log` files. It never forces and never touches `.local/`. A worktree Claude Code locked for an agent stays while the session that locked it runs; once that process has exited, the stale lock is lifted and the worktree removed. A removal that fails is reported, the rest still run, and the exit code is 1.
