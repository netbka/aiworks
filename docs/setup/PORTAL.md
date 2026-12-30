# Connect a private farm

The farm initiates HTTPS pairing and an outbound secure WebSocket on the portal origin (normally port 443). Commands return over that socket. Leave the dashboard on loopback. NAT and shared IP addresses need no port forwarding. Local work continues offline.

## Connect in the local Windows dashboard

Open **Settings → AIWorks Portal** in the browser of the Windows account running the dashboard. The dashboard checks the caller before reading or changing farm settings. An installer can pin the trusted HTTPS origin in a private `portal-origin.txt` beside `supervisor.db`. Otherwise enter it yourself. Check the address against a known source.

1. Open **Farms → Add farm** in your company. Paste the one-time code or the entire displayed pairing command into the local form. The form reads only the address and code. It never runs shell text.
2. Choose a public farm name. Approve that name in the portal, check the local farm ID and address, then choose **Approve and connect** on this computer. The connector runs in a separate worker when the dashboard service starts, even with the browser closed.
3. Choose the local project, its public alias and visibility. Counts are the default. The steps option adds numbered stages, progress and generic error categories. Use **People → Project access** for each colleague. Allow individual commands locally by Person ID only for people you trust.
4. Turning off automatic connection stops the managed worker. Revoke access in the portal to remove remote access immediately, including while offline. To disconnect permanently revoke the local key as well. A CLI connector runs independently. Stop it before enabling automatic connection.

The connector retries network failures with a delay of 1 to 30 seconds. After a dropped live connection it allows a bounded interval for the previous session to expire. Check approval, credentials and other active sessions before restarting a stopped connector.

## Pair once from a terminal instead

Use a reviewed installation with Node 22.5 or later and its dependencies installed. Set `AIWORKS_DATA` to the initialized supervisor data directory. Use `node src/supervisor/cli.mjs portal` in a source checkout where the `aiworks` executable is not installed.

1. In the correct company, choose **Farms → Add farm**. Check the displayed HTTPS origin against the address you trust. The person creating the code will own the farm in this company.
2. On the farm, run the displayed command. To keep the single-use code out of shell history, omit `--code` and pipe just the code to standard input from a secure source. Use `--name` for a public alias, or keep the generated name.
3. Check the exact name in both places. Approve the pending farm in the portal. On the farm, use the returned farm ID and the same origin for local approval.

```sh
aiworks portal status
aiworks portal approve --portal https://portal.example.test --farm <farm-uuid>
aiworks portal share --project example-org/sampleapp --name Orchard
aiworks portal connect
```

Replace angle-bracket placeholders before running commands. Keep the connector running. Changes in another terminal take effect on this connection. A refused key or duplicate session ends the connection. Check approval and run connect again. An uncertain pairing result needs inspection before retrying. Revoke any abandoned pending entry and create a fresh code.

## Share one project

The dashboard lists configured repositories and connected local projects, including idle ones. The terminal command requires a project with a running or paused goal. Only shared projects appear. The alias is public to permitted people, so keep it free of customer details. The portal gets counts by state using opaque task IDs, versions and timestamps for active and paused goals. For individual steps add `--visibility titles` when sharing. The connector generates public labels, keeping original titles, local identifiers, source, logs and reports private. If the full snapshot exceeds 1 MiB or a project has over 2,000 tasks, the connector stops without sending a partial snapshot. Reduce sharing before reconnecting.

In **People → Project access**, the owner selects **No access**, **View only** or **Manage** for each person and project. Management also requires explicit farm-side permission. Verify the person’s ID next to their name in **People**. The ID identifies the account and is not a login credential. Use the same procedure for the owner to control their own project. A role in the company is insufficient.

```sh
aiworks portal allow --project example-org/sampleapp --person <person-uuid> --command pauseProject
aiworks portal allow --project example-org/sampleapp --person <person-uuid> --command resumeProject
aiworks portal disallow --project example-org/sampleapp --person <person-uuid> --command resumeProject
aiworks portal unshare --project example-org/sampleapp
```

Pause stops new work in this project. Running steps finish. Resume requires the trusted revision and applies only to project pauses made through this pairing. A local pause requires local intervention. On itemized projects an explicit `--command retry` lets that person bring forward one pending automatic retry after a worker failure. It preserves retry counts, budget checks, waits for provider limits, blockers and local pauses. Other commands are refused. Revoke in both places when access ends. Unsharing removes the project from the next full snapshot. If offline, revoke portal access there immediately.

## Revoke or roll back

Run `aiworks portal revoke --farm <farm-uuid>` and revoke the farm under **Farms** in the portal. Stop a disconnected process with Ctrl+C. The private key lives in the configured campaign API credential store (Windows Credential Manager by default), under its own reference. Keep the store configuration stable until revoked. The local link, grants and command receipts live in `portal.db` under the data directory. Protect it like the supervisor database. Never copy a pairing to a second computer. Revoke before restoring an old backup. Disconnecting leaves project pauses in place.
