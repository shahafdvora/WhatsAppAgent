# Asks for the Claude token (hidden input) and writes it into .env.
$envFile = Join-Path $PSScriptRoot '.env'
$secure = Read-Host 'Paste the token (sk-ant-oat...) and press Enter' -AsSecureString
$token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()

if ($token -notmatch '^sk-ant-oat') {
  Write-Host 'That does not look like a token (should start with sk-ant-oat). Nothing saved.' -ForegroundColor Red
  exit 1
}

$lines = Get-Content $envFile | Where-Object { $_ -notmatch '^CLAUDE_CODE_OAUTH_TOKEN=' }
$lines += "CLAUDE_CODE_OAUTH_TOKEN=$token"
[IO.File]::WriteAllLines($envFile, $lines)
Write-Host "Saved ($($token.Length) characters)." -ForegroundColor Green
