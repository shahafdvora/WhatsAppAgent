<#
Runs retry_create.py every 10 minutes while this user is logged on, with no
window. The script turns the task off by itself once the server exists.

  powershell -ExecutionPolicy Bypass -File .\deploy\oracle\schedule-retry.ps1           start
  powershell -ExecutionPolicy Bypass -File .\deploy\oracle\schedule-retry.ps1 -Remove   stop and delete

The task name has no "WhatsApp" in it on purpose: upload.ps1 refuses to run
while a WhatsApp task is active, because that would be the bot itself.
#>
param([switch] $Remove)
$ErrorActionPreference = 'Stop'
$name = 'OracleFreeServerRetry'

if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Host "Removed $name."
  return
}

$python = Join-Path $env:USERPROFILE '.oci\venv\Scripts\pythonw.exe'
$script = Join-Path $PSScriptRoot 'retry_create.py'
foreach ($f in $python, $script) { if (-not (Test-Path $f)) { throw "Missing $f" } }

$action = New-ScheduledTaskAction -Execute $python -Argument "`"$script`"" -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force `
  -Description 'Tries to create the free Oracle server for the WhatsApp agent; stops by itself on success.' | Out-Null
Get-ScheduledTask -TaskName $name | Select-Object TaskName, State
