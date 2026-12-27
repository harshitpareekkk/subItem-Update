# Sets the monday code environment variables and secrets for Subitem Update (app 10585380) from your local .env.
# Dry run:  powershell -ExecutionPolicy Bypass -File scripts\set-monday-env.ps1
# Apply:    powershell -ExecutionPolicy Bypass -File scripts\set-monday-env.ps1 -Apply [-BaseUrl https://<monday-code-url>]
# Values are read from .env and never printed. Push again afterwards so the app picks them up.
param(
  [switch]$Apply,
  [string]$BaseUrl = '',
  [string]$AppId = '10585380',
  [string]$Region = ''
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path .env)) { Write-Host 'No .env in this folder. Run this from the project folder.'; exit 1 }
if (-not (Get-Command mapps.cmd -ErrorAction SilentlyContinue)) { Write-Host 'mapps is not installed. Run: npm.cmd i -g @mondaycom/apps-cli'; exit 1 }

$Skip = @('PORT', 'MONDAY_API_TOKEN', 'NODE_TLS_REJECT_UNAUTHORIZED', 'ALLOW_MISSING_AUTH', 'ALLOW_INSECURE_JWT', 'TRUST_PROXY_LOCAL')
$SecretPattern = 'SECRET|TOKEN|KEY|PASSWORD|PRIVATE'

$values = [ordered]@{}
foreach ($line in Get-Content .env) {
  if ($line -match '^\s*#' -or $line -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$') { continue }
  $key = $Matches[1]
  $value = $Matches[2].Trim()
  if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
    $value = $value.Substring(1, $value.Length - 2)
  }
  $values[$key] = $value
}

$values['LOG_LEVEL'] = 'info'
$values['NODE_ENV'] = 'production'
if ($BaseUrl) {
  $base = $BaseUrl.TrimEnd('/')
  $values['PUBLIC_BASE_URL'] = $base
  $values['OAUTH_REDIRECT_URI'] = "$base/oauth/callback"
}
if (-not $values['MONDAY_APP_ID']) { $values['MONDAY_APP_ID'] = $AppId }

$required = @('MONDAY_SIGNING_SECRET', 'PUBLIC_BASE_URL')
$recommended = @('TOKEN_ENCRYPTION_KEY', 'MONDAY_CLIENT_ID', 'MONDAY_CLIENT_SECRET', 'OAUTH_REDIRECT_URI', 'ADMIN_API_KEY')
$missing = $required | Where-Object { [string]::IsNullOrWhiteSpace($values[$_]) }
if ($missing) {
  Write-Host "Missing in .env (the server will not start without them): $($missing -join ', ')"
  if ($Apply) { exit 1 }
}
$notSet = $recommended | Where-Object { [string]::IsNullOrWhiteSpace($values[$_]) }
if ($notSet) { Write-Host "Not set (optional, needed for OAuth or the admin routes): $($notSet -join ', ')" }

$regionArgs = @()
if ($Region) { $regionArgs = @('-z', $Region) }
$failed = 0

foreach ($key in $values.Keys) {
  $value = $values[$key]
  if ($Skip -contains $key) { Write-Host "skip      $key (local only)"; continue }
  if ([string]::IsNullOrWhiteSpace($value)) { Write-Host "skip      $key (empty in .env)"; continue }
  $kind = if ($key -match $SecretPattern) { 'secret' } else { 'env' }
  if (-not $Apply) { Write-Host ("would set {0,-6} {1}" -f $kind, $key); continue }

  $output = & mapps.cmd "code:$kind" -i $AppId -m set -k $key -v $value @regionArgs 2>&1
  if ($LASTEXITCODE -eq 0) {
    Write-Host ("set       {0,-6} {1}" -f $kind, $key)
  } else {
    $failed++
    $message = ($output | Out-String).Replace($value, '***').Trim()
    Write-Host ("FAILED    {0,-6} {1}: {2}" -f $kind, $key, $message)
  }
}

if (-not $Apply) {
  Write-Host ''
  Write-Host 'Dry run only. Add -Apply to set them.'
} elseif ($failed) {
  Write-Host ''
  Write-Host "$failed value(s) failed. Fix them, run again, then push."
  exit 1
} else {
  Write-Host ''
  Write-Host 'Done. Run "mapps.cmd code:push -i 22259381" again so the app picks up the new values.'
}
