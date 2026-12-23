# AIWorks registers the farm watch as a per-user Windows scheduled task (AW-027).
# Every 10 minutes, and at logon, it runs scripts\supervisor\farm-watch.mjs once from the pinned runtime checkout: one
# short read of the supervisor's store and files, which sends the owner an alert when the farm is not working
# (src/supervisor/farm-watch.mjs). It is a task of its own because the alert must come from outside the supervisor:
# deploy.ps1 disables the supervisor and dashboard tasks for a deploy and never touches this one.
# Usage: powershell -NoProfile -File scripts\supervisor\install-watch-task.ps1 -Checkout C:\example\aiworks\.local\runtime -DataDir C:\example\aiworks\.local\supervisor
# -DefinitionOnly prints the task definition as JSON and changes nothing.
param(
  [Parameter(Mandatory = $true)] [string] $Checkout,
  [Parameter(Mandatory = $true)] [string] $DataDir,
  [string] $TaskName = 'AIWorks Watch',
  [int] $Minutes = 10,
  [switch] $DefinitionOnly
)
$ErrorActionPreference = 'Stop'
# deploy.ps1 passes paths written with forward slashes; the task's working directory and arguments take Windows paths.
$Checkout = [IO.Path]::GetFullPath($Checkout)
$DataDir = [IO.Path]::GetFullPath($DataDir)
$node = (Get-Command node).Source
$watch = Join-Path $Checkout 'scripts\supervisor\farm-watch.mjs'
if (-not $DefinitionOnly -and -not (Test-Path $watch)) { throw "missing $watch" }
$command = "& '$node' --no-warnings '$watch' --data '$DataDir'"
# conhost.exe --headless: a console without a window, as for the supervisor task (install-windows-task.ps1).
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
$action = New-ScheduledTaskAction -Execute $conhost -Argument "--headless `"$powershell`" -NoProfile -Command `"$command`"" -WorkingDirectory $Checkout
$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
# No repetition duration means indefinitely.
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$repeat.Repetition.StopAtDurationEnd = $false
$trigger = @($logon, $repeat)
# One check is a few seconds; a check that hangs is ended so the next one runs.
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew -StartWhenAvailable `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
if ($DefinitionOnly) {
  [ordered]@{ taskName = $TaskName; execute = $action.Execute; arguments = $action.Arguments
    triggers = @($trigger | ForEach-Object { [ordered]@{ kind = $_.CimClass.CimClassName; startBoundary = $_.StartBoundary
      interval = $_.Repetition.Interval; duration = $_.Repetition.Duration; stopAtDurationEnd = $_.Repetition.StopAtDurationEnd } })
    multipleInstances = "$($settings.MultipleInstances)"; executionTimeLimit = $settings.ExecutionTimeLimit } | ConvertTo-Json -Depth 4
  return
}
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
