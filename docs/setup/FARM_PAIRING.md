# Pair a device with an owner-managed campaign registry

Use a merged AIWorks installation on each device. Each farm keeps its own supervisor database, workers, project grants and credential store. Configure the dedicated loopback campaign API using the [supervisor runbook](../SUPERVISOR.md). Enable only the project references that device should serve. Put its authenticated HTTPS ingress on the dedicated campaign API port. Keep the dashboard on loopback.

Add this separate top-level setting to the device's private supervisor configuration. Both addresses are chosen by the installer. The registry receives the selected project's campaign credential. Trust its identity and HTTPS certificate before setting the origin.

```json
{
  "farmPairing": {
    "registryOrigin": "https://registry.example.org",
    "publicUrl": "https://worker.example.org/"
  }
}
```

Generate a project-scoped campaign token through the installed CLI and credential broker if this device does not yet have one. Configure a dedicated campaign API port. Confirm that the registry reaches the intended ingress and that requests without a token receive a generic authentication refusal. On the registry, sign in as its configured owner. Issue a short-lived device invitation for that same HTTPS farm address. On the farm, supply the code through standard input. For example, in PowerShell 7:

```powershell
Read-Host -MaskInput 'One-time device invitation' | node scripts/pair-farm.mjs --data .local/supervisor --project example-project
```

The command checks the local credential resolves uniquely to the selected project. It sends it over TLS to the locally configured registry, refuses redirects and prints only the permanent farm ID and admission state. The registry must implement the authenticated, one-time `POST /api/farm-enrollment` contract. A new farm starts with admission paused. In the owner panel select the allowed project and work type, set one slot, and test an authorized synthetic campaign before opening ordinary admission.

If the confirmation was lost, inspect the owner registry first. An invitation expires after ten minutes and is consumed once. To retire a farm, pause admission, reconcile outstanding campaign IDs on that same device, then revoke the registry entry and rotate the device's scoped key. Keep each finished report with its original farm and campaign ID.
