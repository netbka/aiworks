# Additional check services

A check service can run an additional check of an exact published commit on another computer. Its result is information; it does not replace the required local gate. The one exception is a repository whose tests must run on one test host: there that host's receipt replaces the local gate as proof ([Required test host](#required-test-host), [AW-026](../DECISIONS.md#aw-026---a-required-test-hosts-receipt-replaces-the-local-gate-as-proof-for-its-repository)). The managed gate helper always runs its local command inside the exclusive host slot and proves that command's complete process tree has stopped before publishing its exit.

Code: src/supervisor/check-services.mjs holds the settings, client and exact-revision result validation; src/supervisor/check-service-caller.mjs is the authorized caller that offers verified commits (see [Offering verified commits](#offering-verified-commits)). The gate helper does not offer jobs, accept a remote result as its local exit, or cancel service jobs. Existing configuration and historical receipts remain intact.

The caller offers only the exact commit a verifier accepted, once that commit is on origin (or, for a service with `"sources": true`, as a bundle). The client checks service health, polls its own job and bounds its waits. A missing, busy, unreachable or unsuitable service is no barrier to the local checks, publication or merge. One exception concerns a step, not an offer: when a worker's own result says its task needs a listed service that did not answer, and the supervisor proves that service unreachable, the step waits for it, without a run and for at most 24 hours ([SUPERVISOR.md](../SUPERVISOR.md), "Required test host unreachable"). An offered job is never duplicated merely because a local gate starts or the supervisor restarts.

## Which answers count

`acceptRemoteResult` validates an additional result. It counts as a service result only when:

- it names the job, project and profile that were submitted, and `requestedSha` is the exact commit;
- `commitSha` (the commit the service actually checked out) is that commit, or empty for a run that never reached checkout;
- the state is terminal.

Then:

| Service state | Additional result |
| --- | --- |
| `passed` with `exitCode` 0, `commitSha` the exact commit, a step whose `phase` ends in `-check`, whose `argv` ends in `run check` and whose `exitCode` is 0 (for a project mapping with `gate`, instead a step whose `argv` ends in exactly those words and whose `exitCode` is 0), and a non-empty `stdout.log` (for a project tested by `scripts/run-tests.mjs`, one with its `# all test files` summary) | service check passed (exit 0), with the local gate still required |
| `test_failure` | service check failed (exit 1) |
| `environment_failure`, `cancelled`, `interrupted` | no accepted additional result; recorded as `environment_failure` |
| a pass missing any of the conditions above | no accepted additional result; recorded as `not_counted` |

A service result never makes a failing local gate pass. The local contained gate remains mandatory even when the additional result passed, except in a repository with a [required test host](#required-test-host), where that host's receipt is the full check and the local gate is not read.

## Requirements for a service

A service of kind `remote-gate-http` must provide the following.

### Network and TLS

- HTTPS on a fixed address that the AIWorks computer can reach, normally on the local network. Reserve the address (for example a DHCP reservation), because the certificate names it.
- A certificate for that address, signed by a CA certificate that you copy to the AIWorks computer (`caFile`). AIWorks trusts only that certificate for the service, never the system store, and never disables verification.
- Access control: either by network address (the reference service admits callers by address and lets a caller read and cancel only its own jobs), or by a credential under a documented authentication contract (see [Authentication](#authentication)). Either way a caller reads and cancels only its own jobs.
- Requests and answers are small JSON, except `stdout.log`. AIWorks reads at most 64 MiB of any answer. It ends a request that has not completed within 30 seconds in total (5 minutes for `stdout.log`).

### Routes

| Route | Answer |
| --- | --- |
| `GET /health` | `{"status":"ok"}` when it accepts jobs |
| `POST /v1/jobs` with `{ idempotencyKey, projectId, commitSha, profile, timeoutSeconds, aiworksTaskId }` | `{ jobId, state, spec }`, where `jobId` is a UUID and `spec` repeats `commitSha`, `projectId` and `profile`. The same `idempotencyKey` with the same body returns the same job. AIWorks sends `aiworksTaskId` as `<campaign>-<task>`: letters, digits, dot, dash and underscore only. |
| `GET /v1/jobs/<jobId>` | `{ jobId, state, waiting? }` |
| `GET /v1/jobs/<jobId>/result` | the result described below, once the state is terminal |
| `GET /v1/jobs/<jobId>/artifacts/stdout.log` | the gate's output as text |
| `POST /v1/jobs/<jobId>/cancel` with `{}` | cancels a pending or running job of this caller |
| `POST /v1/sources` with a git bundle (only for a service configured with `"sources": true`) | `{ sourceId, projectId, commitSha, sizeBytes, sha256 }`; see [Unpublished commits as a bundle](#unpublished-commits-as-a-bundle) |

States: `pending` (queued; `waiting.reason` may say why, such as too little free memory), `running`, then one terminal state: `passed`, `test_failure`, `environment_failure`, `cancelled` or `interrupted`.

The result holds at least `jobId`, `projectId`, `profile`, `requestedSha`, `commitSha`, `state`, `exitCode` and `commands`, a list of `{ phase, argv, exitCode }` for every step the service ran. The full gate step must be listed with its real `argv` (ending in `run check`, or in the project mapping's `gate`) and exit code.

### Authentication

A service that requires a credential must document exactly how it is sent, and the operator records that contract in the service's `auth` setting. AIWorks never guesses: without `auth` it sends no credential, and a service that then answers `401` or `403` is recorded as unavailable (`the service requires authentication, and no authentication contract is configured for it`). Two schemes are known:

| `auth.scheme` | Sent on every request to the service's fixed routes |
| --- | --- |
| `bearer` | `Authorization: Bearer <value>` |
| `header` | `<auth.header>: <value>`, for a contract that names its own header, such as `X-Check-Key`. `Authorization`, `Cookie`, `Host` and the transport's own headers are not accepted. |

A scheme not in this table (for example Basic or a signed request) is not supported; such a service stays left out until the contract is added here and reviewed.

The value is never in `config.json`, `AIWORKS_CHECK_SERVICES`, a file AIWorks reads or a worker's environment. `auth.tokenRef` names it in the operator's secret store and must start with `aiworks-check-service:`, so it can never name another operator secret. The store is `token-store.mjs`: the Windows Credential Manager by default, or a credential helper command in `auth.credentialStore`.

The authentication contract never leaves the controller. `serve` exports no `auth` in `AIWORKS_CHECK_SERVICES`, and `readCheckServices` drops any `auth` it finds there: every worker inherits that variable and can rewrite it, so a service read from it can never obtain credential headers. The authorized caller (`check-service-caller.mjs`, started by `serve`) builds both the services and the broker only from the controller's own `config.json`: the services from `checkServiceSettings(config)`, the broker from the same entry's `auth.credentialStore` (`asyncTokenReader(entry.auth.credentialStore ?? { kind: "windows" })`, the same store contract as `tokenStoreFrom`, asked without blocking the supervisor), and passes it to `offerOnService` as `broker`. The client has no default broker and never opens a store itself. A resolved value is kept in memory for at most 10 minutes and dropped on a `401` or `403`; it is never written anywhere. It goes only into the request headers to the configured `https` origin (no redirect is followed, and the service certificate is verified against `caFile` as always), and never reaches `gate.log`, an error message or the returned result. An error answer is reduced to its HTTP status; its body is not read.

The service fails closed at every step:

| Situation | Recorded as |
| --- | --- |
| `auth` absent in part, an unknown scheme, a reserved header or an invalid reference | the service is left out at start (`check service left out: ...`) |
| no broker passed, the reference does not resolve, the store cannot tell, or the value is not one printable header line | `unavailable: ...`; no request is sent |
| `401` or `403` from any route | `unavailable (HTTP 401: ...)` |
| no terminal answer within `queueSeconds` plus `timeoutMinutes`, or a state outside the contract | `timeout` or `unavailable`; the job is left to finish on the service |

None of these is a pass, a failure of the code or an approval gate. The required local checks, publication and merge go on regardless.

### Running the gate

- Fetch the project from its `origin` itself and check out the exact requested commit in a fresh workspace, then report the commit it actually checked out as `commitSha`. Never run another commit, a branch tip or a working tree with changes.
- Prepare dependencies from the lock file (for npm projects `npm ci`), then run `npm run check` in that workspace.
- Report `test_failure` only when the gate itself failed. Report a fetch, checkout, install, disk, memory or tooling problem as `environment_failure`, so AIWorks runs the gate itself instead of recording a code failure.
- Keep jobs `pending` while the service has no room. Run one full gate at a time unless the computer clearly has room for more: an overloaded computer turns timing tests into false failures.
- Hold no credentials for publishing. A service only reads `origin`.

## Settings in config.json

Add `checkServices` to the supervisor's `config.json` in its data folder (installation data, never committed). Example with fictional values:

```json
{
  "checkServices": [
    {
      "name": "lab-laptop",
      "kind": "remote-gate-http",
      "baseUrl": "https://192.0.2.10:4319",
      "caFile": "check-services/lab-laptop-ca.crt",
      "projects": {
        "example-org/sampleapp": { "projectId": "sampleapp", "profile": "full" }
      },
      "queueSeconds": 120,
      "timeoutMinutes": 60
    },
    {
      "name": "lab-desktop",
      "kind": "remote-gate-http",
      "baseUrl": "https://192.0.2.20:4319",
      "caFile": "check-services/lab-desktop-ca.crt",
      "projects": {
        "example-org/sampleapp": { "projectId": "sampleapp", "profile": "windows-full" }
      },
      "offer": "verified",
      "auth": {
        "scheme": "bearer",
        "tokenRef": "aiworks-check-service:lab-desktop",
        "credentialStore": { "kind": "command", "command": ["node", "C:/aiworks-data/credential-helper.mjs"] }
      }
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `name` | Your name for the service, shown in `gate.log` and the supervisor log. Letters, digits, dot, dash, underscore. |
| `kind` | The plug-in. Known: `remote-gate-http`. |
| `baseUrl` | The service's `https://` origin only: no path, query or credentials. |
| `caFile` | The CA certificate that signed the service certificate. A relative path is read from the supervisor data folder. |
| `projects` | Which repositories may go to this service: `"<owner>/<repository>"` as in the checkout's `origin`, mapped to the service's own `projectId` and `profile`, and optionally `gate`. Other repositories never go to it. |
| `projects.*.gate` | Optional. For a project whose full gate is not `npm run check`: the last words of that step's `argv`, for example `["npm", "test"]` or `["npm", "run", "unit:test"]` (1 to 16 non-empty words). A pass then counts only when a step whose `argv` ends in exactly those words exited 0. Absent: the step must end in `run check` and its `phase` in `-check`. |
| `projects.*.required` | Optional. `true` makes this service the repository's [required test host](#required-test-host): its receipt, not the local gate, proves that repository's heads and merges. Only with `sources` true or `"full"`; at most one service per repository. An entry that cannot be used keeps its repository required, with a host that never answers (fail closed). |
| `sources` | Optional. `true`: a commit origin does not have yet is sent as a bundle of only the commits origin lacks. `"full"`: every offered commit, also one already on origin, is sent as a self-contained bundle, for a service whose copy of the repository cannot fetch origin (a frozen seed without credentials). Absent or `false`: no bundle is ever sent. See [Unpublished commits as a bundle](#unpublished-commits-as-a-bundle). |
| `queueSeconds` | Added to `timeoutMinutes`, the longest AIWorks waits for an offered job to answer. 10 to 3600, default 120. |
| `timeoutMinutes` | The longest run AIWorks waits for. 5 to 240, default 60. The service is told to stop a minute earlier (`timeoutSeconds`, at least 300). A gate run inside a verification waits at most 75 minutes of it, so it fits the verifier's 120-minute bound. The caller waits the full value: its offers and a required test host's requests run outside any verification, so a slower test host can be given more time. |
| `offer` | `"verified"` lets the caller offer this service each commit a verifier accepted here (see [Offering verified commits](#offering-verified-commits)). Absent: the service is never offered anything. No other value is accepted. |
| `auth` | Only for a service whose contract requires a credential: `{ "scheme": "bearer" \| "header", "header"?: "<name>", "tokenRef": "aiworks-check-service:<name>", "credentialStore"?: { "kind": "windows" } \| { "kind": "command", "command": [...] } }`. `header` is required with scheme `header` and not allowed with `bearer`. Without `credentialStore` the Windows Credential Manager is used. Holds a reference, never the value. See [Authentication](#authentication). |
| `enabled` | `false` leaves the service out without deleting it. |

Several services may be listed. Each repository goes only to the services that list it.

When `serve` starts it checks the entries and puts the accepted ones, without `auth`, in its own environment as `AIWORKS_CHECK_SERVICES`, which every worker and supervisor gate it starts inherits. An entry with a problem is left out and named in the supervisor log (`check service left out: ...`). The caller reads the entries with `"offer": "verified"` from `config.json` itself, never from that variable, and `serve` logs `verified commits are offered to check service(s) ...`. Restart `serve` after changing the settings.

## Offering verified commits

`serve` runs the caller on its own 30-second timer, outside the controller tick. It never changes a task, an operation, a budget, publication, merge, release or the required local gate: every outcome of an offer is information only. The controller alone reads a [required test host](#required-test-host)'s results, as receipts.

1. A verify operation of a commit task finishes with an accepted verdict of the exact head commit (an acceptance the supervisor refused, for example over the verifier's gate run, does not count).
2. The task's repository is the declaration's `target.repository` (`<owner>/<repository>`, compared case-insensitively), or, for a target that names none, its checkout's `origin`. Each service with `"offer": "verified"` that lists that repository is offered the commit once.
3. The commit must be on an origin branch: one of the checkout's `origin/` branches contains it, or `git ls-remote` of origin's address lists it as a branch tip. That `ls-remote` runs outside the checkout, so no value a worker could write into the checkout's configuration (an `uploadpack`, a credential helper, `core.askPass`, an `ext::` transport) runs a command in the supervisor. Until it is (a head verified before its publication), the caller looks again every five minutes. A service with `"sources": true` instead gets the commit as a bundle from the verifier's checkout while that still holds it. A commit that reaches no origin within the offer window is recorded as `unavailable`.
4. The job is submitted under one idempotency key per service, project and commit (`aiworks-verified-<service>-<projectId>-<sha>`), with `aiworksTaskId` `<campaign>-<task>`. At most one offer per service is in flight; the others wait their turn.
5. The caller polls until the job ends, at most `queueSeconds` plus `timeoutMinutes` from the submission. It never cancels a job: a wait that ends, a stop or a restart leaves it running on the service. A stop also ends any request in flight and submits nothing more.
6. A failure that may pass (no answer, an answer cut short, HTTP `5xx` or `429`, an unhealthy `/health`) records nothing: the service is left alone for five minutes and then asked again, and a recorded job is re-attached to rather than resubmitted. Only when such failures last to the end of the offer window is the commit recorded as `unavailable`. Configuration and credential problems, `401`/`403`, another client error, a job the service no longer knows (`404`), a mismatched answer or receipt and a state outside the contract are recorded at once. A finished job without a `stdout.log` (`404` on the log alone) keeps its own state as the verdict, with empty output.

Each step is recorded in the journal of the task's campaign:

| Journal kind | Detail |
| --- | --- |
| `check-service-offered` | `task`, `service`, `sha`, `project`, `jobId`: the service accepted the job |
| `check-service-result` | `task`, `service`, `sha`, `project`, `jobId`, `state`, `exitCode`, `summary`, and the receipt fields: `profile`, `command` (the `argv` of the full gate step the result lists), `commitSha` (the commit the service checked out), `counts` (its test counts, numbers only), `tree` (the commit's tree as this computer reads it), `origin` (the digest of the service's `baseUrl` and `caFile`), and, for a required test host's request, its `attempt` |

`state` is `passed` or `test_failure` (an answer that counts under [Which answers count](#which-answers-count)), `environment_failure` (also for `cancelled` and `interrupted`), `not_counted` (a terminal answer that fails those rules), `unavailable` (a credential problem, `401`/`403`, a mismatched receipt, a state outside the contract, a failure that may pass and lasted to the end of the offer window, or an offer window that ended without an answer) or `timeout`. `summary` is one plain line in which the credential, if any, is replaced by `[credential]`. `status` shows the latest record per service on each task as `checkServices`.

Every offer ends with one `check-service-result`. A commit whose offer window ended without one (its service was busy with another job until then, or its recorded job outlived its wait) is recorded as `unavailable` the next time the caller lists its due offers, once; the caller looks back two windows for such commits.

A restart reads the journal: a commit with a result is never offered to that service again; one with a recorded job and no result re-attaches to that job (its wait still ends at the original bound) and submits nothing; one whose job was accepted but not yet recorded is submitted again under the same key, which the service answers with the same job. Only verifications from the last 24 hours are offered, so turning `offer` on does not send older history.

## Required test host

Some repositories' tests must run on one particular computer. `"required": true` in a service's mapping of a repository ([AW-026](../DECISIONS.md#aw-026---a-required-test-hosts-receipt-replaces-the-local-gate-as-proof-for-its-repository)) makes that service the repository's required test host: its receipt replaces the local gate as proof. Code: `src/supervisor/host-receipt.mjs`.

```json
{ "name": "lab", "kind": "remote-gate-http", "baseUrl": "https://192.0.2.10:4319", "caFile": "check-services/lab-ca.crt", "sources": true,
  "projects": { "example-org/sampleapp": { "projectId": "sampleapp", "profile": "full", "required": true } } }
```

- **Settings.** Only a service with `sources` true or `"full"` may be required, and only one per repository. `offer` is not needed: the caller asks a required host whenever the controller asks for a receipt. `serve` logs `required test host(s) <name> check their repositories' verified heads and refreshed merges`.
- **Fail closed.** An entry that marks a repository as required (`required` set to anything but `false`) keeps that repository required even when the entry cannot be used: switched off (`enabled: false`), malformed (no `sources`, an empty `caFile`, a `required` that is not true or false, ...) or shared with another entry that requires the same repository. The repository then never falls back to the local gate: its verifications and merges wait for a host that cannot answer and end as not done after 24 hours. `serve` logs `WARNING: the required test host of <repository> cannot be used: <why>` at start, and status and the merge wait say why. To stop requiring a host, remove `required` (or set it to `false`) and restart `serve`.
- **Identity.** A receipt counts only when it names the configured service and the digest of its `baseUrl` and the contents of its `caFile`. Device identity is the configured name plus its pinned CA: give each test host its own CA, so that no other computer holding a certificate from the same CA can answer for it. A changed address or CA makes earlier receipts no longer count; the merge gate then asks the host again (below).
- **What counts.** `receiptProblem` accepts a receipt only when it names the required service and origin, the mapped project and profile, the requested commit, checked out as that commit (`commitSha`), the tree to be proved, the state `passed` with exit code 0, and a `command` whose `argv` ends in the full gate words (`run check`, or the mapping's `gate`). A `test_failure` of exactly that commit and tree is a failed check. Anything else (no answer, `environment_failure`, `not_counted`, `unavailable` including a refused credential, `timeout`, a failure that does not name the checked-out commit, another service, origin, commit, tree or command) is an answer that does not count. Receipts come only from the caller, recorded in the journal; no worker file or environment, and no verifier claim, is one.
- **Asking.** The controller records `check-service-requested` (`task`, `service`, `sha`, `project`, `path` of a checkout holding the commit at HEAD, `purpose` `verify`, `merge-gate` or `refresh`, `attempt`, and `operation` for a verification); the caller offers that commit to the host, as a bundle when origin lacks it, one job per attempt. A step asks at once and then only after an answer that did not count, with a pause of 5 minutes that doubles per attempt up to 60 minutes, so one 24-hour wait asks at most about 30 jobs. A request to an unusable host carries `unusable` and only bounds the wait; the caller skips it.
- **Verification.** The verifier of a commit task in that repository is told that the supervisor runs the full gate on test host `<name>` and not to run it itself, and that the host's full gate, not its own, decides test tallies; its local gate is never read, and base compare and the test result cache are not used for it. A rejection is applied as usual. An acceptance is held, with no new worker run, while its verify operation asks the host. Status shows `Verification waits for test host <name>` (wait code `test-host`). A pass becomes the verification's gate (exit, the test counts and the commit; the service's own words are never copied) and the acceptance stands. A counted failure turns the acceptance into a rejection of the head with one blocking finding (`test-host-gate`, with the host's one-line summary), so the implementer repairs it and no other verifier runs on that head.
- **Merge.** When the base moved, the merge refresh builds and checks out the merge commit as before but starts no local gate: it asks the host for that commit (`purpose: "refresh"`, `path` of the refresh worktree), which goes as a bundle, and `merge-refresh-started` records the host. A pass of exactly that commit and tree is `merge-refresh-passed`; a failure is `merge-refresh-failed` and the integration repair; no answer waits with no run (merge wait `test-host`). While it waits, that repository's merge queue waits too, as during any refresh gate, at most for the bound. When the verified head already contains the base, the merge gate (`mergeOne`, `mergeLocal`) needs the host's pass receipt of the head's own tree, usually the one its verification waited for. A head without one, such as one verified before its repository's host was required or before the host's address or CA changed, is asked of the host by the merge gate itself (`purpose: "merge-gate"`, `path` of its newest verifier checkout): a pass merges, a counted failure sends the step back to repair with the `test-host-gate` finding (`merge-test-host-failed`), no answer waits with no run (`test-host`). Group merge and base compare are off for that repository.
- **Bound.** Nothing waits for ever: 24 hours after a step's own wait began (the first request of its verify operation, the first request of the merge gate for that head, or the start of its refresh) without a pass or a counted failure, the step ends as not done with a follow-up item (AW-017). A new verification of the same head starts a new bound. A paused campaign's held verification is never ended; a cancelled one's is not held.
- **Limits.** A brokered verification (code broker, `code-broker.mjs`) still runs the configured full local gate as evidence for its model before the model call; that run proves nothing, and its acceptance waits for the host's receipt like any other. Implementers still run the tests their change can reach locally. A step the verifier keeps rejecting cannot be delivered with known defects in such a repository (AW-017), since that needs a passed full check: it ends as not done.

## Setting one up

1. Install the service on the other computer with the project's toolchain (for example the Node.js version the project requires), and register each project with its `origin` address under a `projectId`.
2. Give the service computer a fixed address and a certificate for it, and copy the CA certificate to the AIWorks computer's data folder.
3. From the AIWorks computer, check reachability: `curl --cacert <caFile> https://<address>:<port>/health` must print `{"status":"ok"}`. If it answers `401`, obtain the service's written authentication contract (scheme and header) before going on.
4. For a service that requires a credential, store its value under a reference in the operator's secret store yourself (for the Windows Credential Manager, a generic credential named by the reference, for example `aiworks-check-service:<name>`; or through the configured credential helper's `set <ref>`, which reads the value from stdin). Never put the value in `config.json`, a command line or a file in the repository. Add `auth` with the documented scheme and that reference.
5. Add the `checkServices` entry and restart `serve`. The supervisor log names the service.
6. To have verified commits offered, add `"offer": "verified"` to the entry and restart `serve`; the supervisor log then names the service (`verified commits are offered to check service(s) ...`). After the next accepted verification of a commit task in a listed repository, the log shows `check service <name> accepted job <jobId> for <campaign>/<task> at <sha>` and later `check service <name> <state> ...`; `status` shows the same per task as `checkServices`, and the journal holds `check-service-offered` and `check-service-result` (see [Offering verified commits](#offering-verified-commits)). Record the exact commit, job id, state and time as operator evidence outside the repository.

## Security notes

- Only the commit identifier, the project and profile names and a short reference (`<campaign>-<task>`) are sent, plus, for a service with `auth`, its own credential to its own origin, and, only for a service with `"sources": true`, the bundle below. No other secret leaves the computer.
- The credential is resolved by the controller's broker, not by a worker. The services environment every worker inherits carries no `auth` at all (no scheme, reference or store), and any `auth` written into it is ignored. A worker that rewrites it can point a service at another address, but that service never receives a credential.
- The services come only from the environment `serve` gives each run, never from a shared file. Every contained worker can write to the gate slot folder. Had the list been a file there, one run could have chosen who answers the gates of other runs and of the supervisor. A worker can change only its own gate's environment, just as it could write its own `gate-exit.log`. The exact-head check (`gateHeadProblem`) and the verifier's independence cover that case.
- Keep `caFile` in a folder workers cannot write, such as the supervisor data folder.
- The service's own words (states, commit ids, errors) are reduced to one plain line before they reach the journal or the supervisor log. Its output is read only for its test counts and is never copied into `gate.log`, a pull request or the journal.
- The caller never cancels a job: a timed-out wait, a stop or a restart leaves it to finish on the service, and a restart re-attaches to it rather than submitting another.

## Still open

- A commit that is not yet on origin can be offered before its publication only to a service configured with `"sources": true`, as a bundle (below); other services get it once origin has it.
- `runOnService`, the client that stood in for a gate, is kept but called by nothing.
- Every 30 seconds the caller reads the finished verify operations of the last 48 hours (24 to offer, 24 more to close the ones whose window ended) and the check-service journal records of their campaigns. That is small today but grows with the number of verifications in the window; an index or a cursor is a follow-up if it shows up in the supervisor's tick times.
- Authentication schemes other than `bearer` and a named `header` are not supported.

## Unpublished commits as a bundle

A service checks a commit that is not on origin yet (a verifier gate before publication, or a merge-refresh result) without write access to anything and without AIWorks's working tree. It is off unless the operator sets `"sources": true` on that service in `config.json`; the operator decides that the service may see the project's unpublished commits. A service without it is never sent a bundle: it is offered the commit only once origin has it.

1. AIWorks (`bundleOf` in `src/supervisor/check-services.mjs`) bundles only a checkout whose `HEAD` is the exact commit, never a working tree: `git bundle create <file> HEAD --not --remotes=origin`. The bundle holds that one head and only the commits no origin branch has, at most 64 MiB.
2. `POST /v1/sources` sends it as `application/x-git-bundle` with headers `X-Project-Id` and `X-Commit-Sha` and the same authentication as every other route.
3. The service fetches origin into its own clone, runs `git bundle verify` there (every prerequisite must already be on origin), requires exactly one head equal to `X-Commit-Sha`, fetches it into a quarantine ref (`refs/aiworks-sources/<sourceId>`, never a branch, never pushed) and answers `{ sourceId, projectId, commitSha, sizeBytes, sha256 }`, with `sha256` the digest of the bytes it received. The same caller, project and commit give the same `sourceId`.
4. AIWorks compares the receipt with what it sent: commit, project, size and digest. On any difference it submits no job and moves on.
5. `POST /v1/jobs` names `sourceId`. The service accepts it only from the caller that uploaded it, for the same project and commit, and never for a custom profile. Everything else in the job, result and acceptance rules is unchanged: `requestedSha` and `commitSha` must still equal the commit.
6. The service drops a source and its quarantine ref after seven days.

A merge-refresh result is a local merge commit: its bundle carries every commit origin lacks, so both parents arrive with it.

### Self-contained bundles

A service whose copy of a repository is only a seed and cannot fetch origin answers a commit it does not hold with `rejected:sha_unknown`, and a `"sources": true` bundle of it with HTTP `422` (its prerequisites are missing). With `"sources": "full"` the caller sends such a service every offered commit, also one already on origin, as a self-contained bundle (`fullBundleOf`): every object the commit reaches, no prerequisite, one head `refs/heads/aiworks-source` at the commit. It is made from the verifier's checkout or, once that is gone, the campaign's checkout, in a new repository of its own that only borrows that checkout's objects, so the checkout is not changed and none of its configuration applies. The 64 MiB limit still holds: a commit whose bundle is larger is recorded `unavailable` with its size and the limit, and a commit no checkout holds yet is looked for again until the offer window ends. Steps 2 to 6 above are unchanged. `"full"` applies to the caller's offers only: `runOnService` treats it like `true` and sends no self-contained bundle.

