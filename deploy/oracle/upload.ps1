<#
Moves the WhatsApp agent from this PC to the Oracle server, once.

  powershell -ExecutionPolicy Bypass -File .\deploy\oracle\upload.ps1 -Server 1.2.3.4 -Key "$env:USERPROFILE\.ssh\oracle-agent.key"

Packs WhatsAppAgent, SecondCoach and Mentally_Coach (without node_modules and
generated output) together with the WhatsApp session (auth\), state.json,
groups\ and the Firebase keys, copies the bundle over SSH and runs setup.sh
on the server. Nothing goes through GitHub or any storage service, and the
local temp bundle is deleted at the end.

After a successful setup the local auth\ folder is renamed, so starting the bot
on this PC by mistake asks to re-link instead of answering next to the server.
#>
param(
  [Parameter(Mandatory = $true)] [string] $Server,
  [Parameter(Mandatory = $true)] [string] $Key,
  [string] $User = 'ubuntu',
  # Leave the year of group messages on this PC; the server starts with none.
  [switch] $SkipGroups
)
$ErrorActionPreference = 'Stop'

$wa = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$agentRoot = Split-Path $wa -Parent
$repos = @('WhatsAppAgent', 'SecondCoach', 'Mentally_Coach')
foreach ($r in $repos) {
  if (-not (Test-Path (Join-Path $agentRoot $r))) { throw "Missing $r in $agentRoot" }
}
if (-not (Test-Path $Key)) { throw "SSH key not found: $Key" }
if (-not (Test-Path (Join-Path $wa 'auth\creds.json'))) {
  throw 'No auth\creds.json here: nothing to move (or it was moved already).'
}

function Get-EnvValue([string] $file, [string] $name) {
  if (-not (Test-Path $file)) { return $null }
  $line = Get-Content $file -Encoding UTF8 | Where-Object { $_ -match "^$name=" } | Select-Object -Last 1
  if (-not $line) { return $null }
  return $line.Substring($name.Length + 1).Trim().Trim('"')
}

# The server has no browser to log in to Claude with.
if (-not (Get-EnvValue (Join-Path $wa '.env') 'CLAUDE_CODE_OAUTH_TOKEN')) {
  throw "No CLAUDE_CODE_OAUTH_TOKEN in .env. Run 'claude setup-token', then .\set-token.ps1, then this script again."
}

# Two bots on the same keys answer every message twice.
$bot = Get-CimInstance Win32_Process | Where-Object {
  ($_.Name -eq 'node.exe' -and $_.CommandLine -match '--env-file' -and $_.CommandLine -match 'src[\\/]index\.js') -or
  ($_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'start-bot')
}
if ($bot) { throw "The bot seems to be running on this PC (PID $($bot.ProcessId -join ', ')). Stop it first." }
$task = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -match 'WhatsApp' -and $_.State -ne 'Disabled' }
if ($task) { throw "Scheduled task '$($task.TaskName -join ', ')' would start the bot here again. Disable it first." }

$stage = Join-Path $env:TEMP ('wa-oracle-' + [guid]::NewGuid().ToString('N'))
$keysDir = Join-Path $stage 'keys'
New-Item -ItemType Directory -Force $keysDir | Out-Null
$bundle = Join-Path $stage 'agent-bundle.tgz'
try {
  # Firebase keys live outside the repos. Copy each once and record which
  # .env variable points at it, so setup.sh can rewrite the C:\ paths.
  $uses = @(
    @{ Env = 'SecondCoach/.env'; Var = 'FIT_AGENT_SERVICE_ACCOUNT' },
    @{ Env = 'Mentally_Coach/.env'; Var = 'MENTALLY_SERVICE_ACCOUNT' },
    @{ Env = 'Mentally_Coach/vendor/SecondCoach/.env'; Var = 'FIT_AGENT_SERVICE_ACCOUNT' }
  )
  $copied = @{}
  $map = @()
  foreach ($u in $uses) {
    $envFile = Join-Path $agentRoot $u.Env
    $p = Get-EnvValue $envFile $u.Var
    if (-not $p) { continue }
    if (-not [IO.Path]::IsPathRooted($p)) { $p = Join-Path (Split-Path $envFile -Parent) $p }
    if (-not (Test-Path $p)) { throw "$($u.Var) in $($u.Env) points to a missing file: $p" }
    $full = (Resolve-Path $p).Path
    if (-not $copied.ContainsKey($full)) {
      $name = (Split-Path $full -Leaf) -replace '[^\w.-]', '_'
      Copy-Item $full (Join-Path $keysDir $name)
      $copied[$full] = $name
    }
    $map += "$($u.Env) $($u.Var) $($copied[$full])"
  }
  if (-not $map) { throw 'No Firebase key found in the .env files of SecondCoach / Mentally_Coach.' }
  [IO.File]::WriteAllText((Join-Path $keysDir 'map.txt'), (($map -join "`n") + "`n"))

  # node_modules is rebuilt on the server (sharp is native). Generated output
  # (charts, reports, backups, snapshots) and logs stay here.
  $exclude = @('node_modules', 'WhatsAppAgent/bin', 'WhatsAppAgent/auth-old', '*.log', 'pairing-code.txt', 'qr.png',
    'SecondCoach/charts', 'SecondCoach/backups', 'SecondCoach/snapshots',
    'Mentally_Coach/output', 'Mentally_Coach/responses')
  if ($SkipGroups) { $exclude += 'WhatsAppAgent/groups' }
  $tarArgs = @('-czf', $bundle) + ($exclude | ForEach-Object { "--exclude=$_" }) +
    @('-C', $agentRoot) + $repos + @('-C', $stage, 'keys')
  & tar.exe @tarArgs
  if ($LASTEXITCODE -ne 0) { throw "tar failed ($LASTEXITCODE)" }

  $target = "$User@$Server"
  $ssh = @('-i', $Key, '-o', 'StrictHostKeyChecking=accept-new')
  Write-Host ('Copying {0:N1} MB to {1} ...' -f ((Get-Item $bundle).Length / 1MB), $target)
  & scp.exe @ssh $bundle "$($target):/tmp/agent-bundle.tgz"
  if ($LASTEXITCODE -ne 0) { throw 'scp failed (bundle)' }
  & scp.exe @ssh (Join-Path $PSScriptRoot 'setup.sh') "$($target):/tmp/agent-setup.sh"
  if ($LASTEXITCODE -ne 0) { throw 'scp failed (setup.sh)' }

  Write-Host 'Running setup on the server (5-10 minutes) ...'
  & ssh.exe @ssh $target 'sed -i ''s/\r$//'' /tmp/agent-setup.sh && bash /tmp/agent-setup.sh /tmp/agent-bundle.tgz'
  if ($LASTEXITCODE -ne 0) { throw "setup.sh failed on the server (exit $LASTEXITCODE). Nothing was changed on this PC." }

  $moved = Join-Path $wa ('auth.moved-to-oracle-' + (Get-Date -Format 'yyyy-MM-dd'))
  Rename-Item (Join-Path $wa 'auth') $moved
  Write-Host "Done. Local auth\ renamed to $(Split-Path $moved -Leaf): the bot now lives on the server only." -ForegroundColor Green
}
finally {
  Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
}
