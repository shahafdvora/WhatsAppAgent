<#
Asks the Oracle server whether the bot is alive and shows a Windows
notification when it isn't, and again when it recovers.

  powershell -ExecutionPolicy Bypass -File .\deploy\oracle\watch.ps1 -Install   check every 10 minutes
  powershell -ExecutionPolicy Bypass -File .\deploy\oracle\watch.ps1 -Remove    stop checking
  powershell -ExecutionPolicy Bypass -File .\deploy\oracle\watch.ps1            check once now

Alerts after two failed checks in a row, so a short reconnect stays quiet, and
repeats every 6 hours while the problem lasts. Says nothing while this PC is
offline. Log and state: ~\.oci\watch.log, ~\.oci\watch.json.
The task name has no "WhatsApp" in it: upload.ps1 takes such a task for the bot.
#>
param(
  [switch] $Install,
  [switch] $Remove,
  [string] $Server,
  [string] $Key = (Join-Path $env:USERPROFILE '.ssh\oracle-agent.key'),
  # For testing the alert without touching the real bot.
  [string] $Service = 'whatsapp-agent',
  [string] $StateName = 'watch'
)
$ErrorActionPreference = 'Stop'
$task = 'OracleAgentWatch'
$dir = Join-Path $env:USERPROFILE '.oci'

if ($Remove) {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false
  Write-Host "Removed $task."
  return
}
if ($Install) {
  # conhost --headless: no window flashes every 10 minutes.
  $ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" `
    -Argument "--headless `"$ps`" -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
  Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -Force `
    -Description 'Checks that the bot on the Oracle server is alive and alerts when it is not.' | Out-Null
  Get-ScheduledTask -TaskName $task | Select-Object TaskName, State
  return
}

$stateFile = Join-Path $dir "$StateName.json"
$logFile = Join-Path $dir "$StateName.log"

function Write-Log([string] $text) {
  $line = '{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $text
  if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 500KB) { Move-Item $logFile "$logFile.old" -Force }
  Add-Content $logFile $line -Encoding UTF8
  Write-Host $line
}

function Show-Alert([string] $title, [string] $text, [string] $icon) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $n = New-Object System.Windows.Forms.NotifyIcon
  $n.Icon = [System.Drawing.SystemIcons]::$icon
  $n.Visible = $true
  $n.ShowBalloonTip(20000, $title, $text, $(if ($icon -eq 'Information') { 'Info' } else { 'Warning' }))
  Start-Sleep 15
  $n.Dispose()
}

function Test-Online {
  foreach ($h in 'www.google.com', 'www.microsoft.com') {
    $c = New-Object Net.Sockets.TcpClient
    try { if ($c.ConnectAsync($h, 443).Wait(5000)) { return $true } } catch { } finally { $c.Dispose() }
  }
  return $false
}

if (-not $Server) { $Server = (Get-Content (Join-Path $dir 'server-ip.txt') -TotalCount 1).Trim() }

# Only the state and the kind of the last events leave the server, never message text.
$remote = "systemctl is-active $Service; " +
  "sudo journalctl -u $Service -n 2000 --no-pager -o cat | grep -oE '^[0-9:]+ (connected as|connection closed|STOPPED)' | tail -1 | cut -d' ' -f2-; " +
  "sudo journalctl -u $Service --since '-24h' --no-pager -o cat | grep -oE '^[0-9:]+ (->|claude failed)' | tail -1 | cut -d' ' -f2-; echo end"
$ErrorActionPreference = 'Continue'
$out = @(& ssh.exe -i $Key -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=10 "ubuntu@$Server" $remote 2>$null)
$ErrorActionPreference = 'Stop'

$problem = $null
if ($out -notcontains 'end') {
  if (-not (Test-Online)) { Write-Log 'this PC is offline; skipped'; return }
  $problem = 'אין תשובה מהשרת. ייתכן ש-Oracle עצרה אותו.'
}
elseif ($out -contains 'STOPPED') { $problem = 'הסוכן נעצר: וואטסאפ ניתק או חסם אותו, או שרץ עותק נוסף.' }
elseif ($out[0] -ne 'active') { $problem = 'הסוכן לא פועל בשרת.' }
elseif ($out -contains 'connection closed') { $problem = 'הסוכן פועל, אבל לא מחובר לוואטסאפ.' }
elseif ($out -contains 'claude failed') { $problem = 'הסוכן מחובר, אבל Claude נכשל בתשובה האחרונה.' }

$state = @{ fails = 0; alerted = '' }
if (Test-Path $stateFile) {
  try { $j = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json; $state.fails = [int]$j.fails; $state.alerted = [string]$j.alerted } catch { }
}

if (-not $problem) {
  Write-Log 'ok'
  $recovered = $state.alerted
  '{"fails":0,"alerted":""}' | Set-Content $stateFile -Encoding UTF8
  if ($recovered) { Show-Alert 'הסוכן חזר לעבוד' 'הסוכן בוואטסאפ פועל ומחובר שוב.' 'Information' }
  return
}

$state.fails++
$due = $state.fails -ge 2 -and (-not $state.alerted -or ((Get-Date) - [datetime]::ParseExact($state.alerted, 's', $null)).TotalHours -ge 6)
if ($due) { $state.alerted = (Get-Date).ToString('s') }
$state | ConvertTo-Json -Compress | Set-Content $stateFile -Encoding UTF8
Write-Log "PROBLEM ($($state.fails)): $problem"
if ($due) { Show-Alert 'בעיה בסוכן הוואטסאפ' "$problem פתח את Claude וכתוב: הסוכן נפל" 'Warning' }