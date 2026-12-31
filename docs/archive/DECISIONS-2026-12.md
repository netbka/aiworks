# Archived decisions · 31 December 2026

Historical text only. Use the [current decisions](../DECISIONS.md) for instructions. AW-028 covers the portal, AW-017 replaces AW-016, and AW-024 limits AGY code roles to reports. The old AW-028 omitted the bounded retry.

~~~~markdown
## AW-006 - No cross-machine dashboard view

One installation owns one state directory and its local services. Combined machine views are not part of the current access model.
~~~~

~~~~markdown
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
~~~~

~~~~markdown
## AW-024 - AGY may take every worker role, behind a switch

Accepted by the owner on 2026-11-19. AGY (`agy-cli`) is no longer limited to web acceptance: with `config.json` `"agy": { "codeRoles": true }` it may take ordinary tasks. The switch is off by default, and with it off every refusal, route and digest is exactly as before. Web acceptance is unchanged; web build tasks and the coordinator stay Claude-only, and AGY keeps its single login (no CAAM rotation).

Narrowed on 2026-11-21, before the switch was first used, after an independent review and a probe of agy 1.5.9 on Windows; a second review re-confirmed the sandbox denial on agy 1.5.14. On Windows an agy command rule matches only an exact command line, so no rule can deny `git push`, `gh pr merge` or a deploy script in all their forms. The only thing that contains an agy command is its terminal sandbox, which has no network and keeps `.git` read-only, so no commit can be made inside it. AGY therefore takes **report tasks only**, in both roles: planning steps (including PLAN and ACCEPT), report tasks and their verification. A commit task, to implement or to verify, stays with the other providers.

A code run works in the task worktree with a run-local profile home, no MCP server and auto-update off (every AGY run, browser mode included, keeps auto-update off). Every command runs in agy's sandbox: `toolPermission` is `proceed-in-sandbox`, and there is no command allow rule, because one would also approve leaving the sandbox. A request to leave it needs an approval that print mode refuses, and the result reports it. File reads are allowed; file writes, URL reading, browser navigation and MCP are denied. The sandbox is the lock; the after-the-fact audit is a second check. It holds the task for the owner as a boundary violation for any of these: a tool outside the code allowlist, a write, an MCP call, a refused sandbox exit, a permission mode other than `proceed-in-sandbox`, or a command line whose text names a publication, merge, deploy, remote-shell, history-writing or Git alias command (`agy.mjs` `DENIED_COMMANDS`). It reads only the command text and does not promise to catch every form: a command assembled at run time, or one it does not recognise, escapes it, and the sandbox still holds then. To keep its time linear it reads a bounded number of words after each command name; a line that goes past one of those bounds, a command line over 64 KiB, or command text past 4 MiB in one run, is a violation too, because the audit could not read all of it. AGY loads project extensions (hooks, plugins, rules, agents, sidecars, skills, workflows) from a `.agents`, `.agent`, `_agents` or `_agent` folder; on 1.5.14 such hooks ran outside the sandbox and never appeared in the event log. A checkout with any of these folders, with any content or none, in its own directory or any directory above it up to the filesystem root (the main checkout above a linked worktree included), is not given to AGY in code mode. That refusal holds AGY off the one task whose checkout it is: the task goes to the next provider, and AGY is not put on hold for the campaign's other tasks. It lasts until the campaign is rechecked, and the routing receipt records it. When no other provider can take the task, the campaign stops with that refusal as its cause, and removing the folder is the fix. Code mode needs no Chrome. With adaptive planning on, a code run gets its stage's schema and keeps its amendment, uncovered items and follow-ups.
~~~~

~~~~markdown
## AW-028 - Outbound project controls are opt-in

AW-003 keeps the dashboard local. The separate connector trusts only the operator-approved HTTPS origin to authenticate users and enforce ownership and project grants. It proves possession of a per-pairing Ed25519 key over WSS. An origin compromise can impersonate a locally allowed person within the allowed commands. The operator must therefore enable each person and command per project on the farm. All defaults are closed.

Only pause and resume are supported. Each action binds the local project to the versions in the last snapshot and passes through the dashboard's transactional scope checks. Resume also requires the trusted main and a recorded pause by this pairing. A durable local intent and the supervisor's request receipt prevent replay after a crash. Permission changes serialize with execution. No remote command can grant rights, attach projects, start the connector or change configuration. See [setup](setup/PORTAL.md).
~~~~

## Superseded broker instructions

See [the current worker policy](../SUPERVISOR.md#optional-codex-code-broker) and [AW-026](../DECISIONS.md#aw-026---a-required-test-hosts-receipt-replaces-the-local-gate-as-proof-for-its-repository).

~~~~markdown
- Limits: a brokered verification (code broker) still runs the configured full local gate as evidence for its model, which proves nothing here; implementers still run the tests their change can reach locally; and a step the verifier keeps rejecting cannot be delivered with known defects in such a repository, since that needs a passed full check, so it ends as not done.

A contained Windows commit probe failed creating the linked worktree's shared Git `index.lock` with permission denied. Codex commit implementation is therefore unavailable before admission on Windows. Codex also never verifies a commit task on Windows: its read-only sandbox cannot create `node_modules` or temp files, so it cannot run the repository's tests, and the chain skips it instead of spending a round ([#113](https://github.com/example-org/aiworks/issues/113)). Report tasks remain eligible in both roles. No Git-directory ACLs or sandbox write roots are broadened. Cursor commit roles also remain unavailable pending a scoped publication-denial adapter. Cursor Agent 2026.10.01 rejects enabled native sandbox mode on Windows, and the 2026.11.05 Windows helper still provides no filesystem isolation. The direct native route remains unavailable there; the optional research transport below uses a supported Linux sandbox. Configured priority does not assert that all three providers support every role or host. Metadata probes do not consume campaign worker runs or prove a model task succeeded.

The verifier receives every changed file, the complete diff, and the actual full-gate evidence.
Its gate runs inside the ordinary owned Windows job before the fresh model session. Timeout and
cancellation contain the check's descendants too. A private parent-child channel pins the selected
gate request; its durable command digest, checkout and exact head must match before evidence is
used, so a later same-head gate cannot substitute another command. Existing exact-head, independent-verification,
publication, workflow-path and merge checks still decide acceptance. This route is an additional
static-chain capability; it does not make native Windows Cursor or Windows Codex commit roles
available, add a provider, or enable automatic model routing. A grant never permits deployment.
~~~~
