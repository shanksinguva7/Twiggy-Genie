#Requires -Version 5.1
<#
.SYNOPSIS
Creates or updates Twiggy Genie on Azure App Service (Linux, B1, Node 22) and deploys
the current checkout. Safe to re-run: existing resources are reused and settings are
re-applied.

.DESCRIPTION
Prerequisites: the Azure CLI, signed in (az login) with the target subscription
selected, and DATABASE_URL set in this PowerShell session (see docs/deploy-azure.md).
DATABASE_URL is passed to Azure through a temporary file, never on a command line,
and is never printed.

.EXAMPLE
.\scripts\deploy-azure.ps1 -ResourceGroup twiggy-genie-rg -AppName twiggy-genie-abc123 -Region centralindia
#>
param(
  [Parameter(Mandatory = $true)][string]$ResourceGroup,
  [Parameter(Mandatory = $true)][string]$AppName,
  [Parameter(Mandatory = $true)][string]$Region
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$PlanName = "$AppName-plan"
$Sku = 'B1'
$Runtime = 'NODE:22-lts'
$Port = '8080'                          # App Service's default for its Node images
$StartupCommand = 'npm run start:prod'  # migrate, then serve
$HealthCheckPath = '/health'            # never /health/db: a database blip must not fail the app

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$zipPath = Join-Path $root '.deploy\app.zip'

# --- preflight: nothing is created until every check passes -------------------------

if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL)) {
  throw 'DATABASE_URL is not set in this session. Set it first (see docs/deploy-azure.md); the script will not run without it.'
}
if ($env:DATABASE_URL -notmatch '^postgres(ql)?://.+') {
  throw 'DATABASE_URL must start with postgres:// or postgresql://. (Its value is not shown.)'
}
if ($env:DATABASE_URL -notmatch '[?&]sslmode=verify-full(&|$)') {
  Write-Warning 'DATABASE_URL has no sslmode=verify-full. Without it the database connection may be unencrypted or unverified. (Its value is not shown.)'
}
if ($AppName -notmatch '^[a-zA-Z0-9][a-zA-Z0-9-]{0,58}[a-zA-Z0-9]$') {
  throw 'AppName must be 2-60 letters, digits or hyphens, not starting or ending with a hyphen.'
}
if ($ResourceGroup -notmatch '^[-\w\._\(\)]{1,90}$' -or $ResourceGroup.EndsWith('.')) {
  throw 'ResourceGroup must be 1-90 letters, digits, hyphens, underscores, periods or parentheses.'
}
if ($Region -notmatch '^[a-z0-9]+$') {
  throw 'Region must be an Azure region name such as centralindia (run: az account list-locations -o table).'
}
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'The Azure CLI (az) is not installed or not on PATH.'
}

# Runs az, echoes the command (never contains secrets), and stops on a non-zero exit.
function Invoke-Az([string[]]$AzArgs) {
  Write-Host "> az $($AzArgs -join ' ')"
  & az @AzArgs
  if ($LASTEXITCODE -ne 0) { throw "az $($AzArgs[0..1] -join ' ') failed (exit $LASTEXITCODE)" }
}

# True when the az command succeeds; used for "does this resource exist" checks.
function Test-Az([string[]]$AzArgs) {
  Write-Host "> az $($AzArgs -join ' ')"
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & az @AzArgs 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  }
  finally {
    $ErrorActionPreference = $prev
  }
}

# Writes JSON to a temp file (UTF-8, no BOM) for az's @file arguments.
function New-JsonTempFile($Value) {
  $path = [System.IO.Path]::GetTempFileName()
  [System.IO.File]::WriteAllText($path, (ConvertTo-Json -InputObject $Value -Compress), (New-Object System.Text.UTF8Encoding $false))
  return $path
}

if (-not (Test-Az @('account', 'show', '--output', 'none'))) {
  throw 'Not signed in to Azure. Run: az login   (then: az account set --subscription <id>)'
}
Write-Host "> az account show --query name --output tsv"
$subscription = & az account show --query name --output tsv
Write-Host "subscription: $subscription"

# --- build first, so a broken build never touches Azure -----------------------------

& (Join-Path $PSScriptRoot 'package-app.ps1') -OutFile $zipPath

# --- resources (idempotent) ---------------------------------------------------------

Invoke-Az @('group', 'create', '--name', $ResourceGroup, '--location', $Region, '--output', 'none')

if (Test-Az @('appservice', 'plan', 'show', '--resource-group', $ResourceGroup, '--name', $PlanName, '--output', 'none')) {
  Invoke-Az @('appservice', 'plan', 'update', '--resource-group', $ResourceGroup, '--name', $PlanName, '--sku', $Sku, '--output', 'none')
}
else {
  Invoke-Az @('appservice', 'plan', 'create', '--resource-group', $ResourceGroup, '--name', $PlanName,
    '--location', $Region, '--sku', $Sku, '--is-linux', '--output', 'none')
}

if (-not (Test-Az @('webapp', 'show', '--resource-group', $ResourceGroup, '--name', $AppName, '--output', 'none'))) {
  Invoke-Az @('webapp', 'create', '--resource-group', $ResourceGroup, '--plan', $PlanName, '--name', $AppName,
    '--runtime', $Runtime, '--output', 'none')
}

# --- app settings first, so the first start already has DATABASE_URL ---------------

$settingsFile = New-JsonTempFile ([ordered]@{
    DATABASE_URL                   = $env:DATABASE_URL
    NODE_ENV                       = 'production'
    TRUST_PROXY                    = '1'
    PORT                           = $Port
    WEBSITES_PORT                  = $Port
    SCM_DO_BUILD_DURING_DEPLOYMENT = 'false'   # the zip is prebuilt with production node_modules
  })
try {
  # --output none: az would otherwise print the settings back.
  Invoke-Az @('webapp', 'config', 'appsettings', 'set', '--resource-group', $ResourceGroup, '--name', $AppName,
    '--settings', "@$settingsFile", '--output', 'none')
}
finally {
  Remove-Item -LiteralPath $settingsFile -Force -ErrorAction SilentlyContinue
}

# --- site configuration -------------------------------------------------------------

Invoke-Az @('webapp', 'update', '--resource-group', $ResourceGroup, '--name', $AppName, '--https-only', 'true', '--output', 'none')

Invoke-Az @('webapp', 'config', 'set', '--resource-group', $ResourceGroup, '--name', $AppName,
  '--always-on', 'true', '--startup-file', $StartupCommand,
  '--min-tls-version', '1.2', '--ftps-state', 'Disabled', '--output', 'none')

# JSON file rather than inline JSON: Windows PowerShell mangles quotes passed to az.
$healthFile = New-JsonTempFile @{ healthCheckPath = $HealthCheckPath }
try {
  Invoke-Az @('webapp', 'config', 'set', '--resource-group', $ResourceGroup, '--name', $AppName,
    '--generic-configurations', "@$healthFile", '--output', 'none')
}
finally {
  Remove-Item -LiteralPath $healthFile -Force -ErrorAction SilentlyContinue
}

Invoke-Az @('webapp', 'log', 'config', '--resource-group', $ResourceGroup, '--name', $AppName,
  '--docker-container-logging', 'filesystem', '--output', 'none')

# --- deploy -------------------------------------------------------------------------

Invoke-Az @('webapp', 'deploy', '--resource-group', $ResourceGroup, '--name', $AppName,
  '--src-path', $zipPath, '--type', 'zip', '--output', 'none')

# --- report (no secrets in these fields) -------------------------------------------

Invoke-Az @('webapp', 'config', 'show', '--resource-group', $ResourceGroup, '--name', $AppName,
  '--query', '{alwaysOn:alwaysOn, healthCheckPath:healthCheckPath, runtime:linuxFxVersion, startup:appCommandLine, minTls:minTlsVersion}',
  '--output', 'table')

Write-Host "> az webapp show --resource-group $ResourceGroup --name $AppName --query defaultHostName --output tsv"
$hostName = & az webapp show --resource-group $ResourceGroup --name $AppName --query defaultHostName --output tsv
if ($LASTEXITCODE -ne 0 -or -not $hostName) { throw 'Could not read the app hostname.' }
$baseUrl = "https://$hostName"
Write-Host "deployed: $baseUrl"

Push-Location $root
try {
  & npm run smoke '--' $baseUrl   # quoted: PowerShell can swallow a bare --
  if ($LASTEXITCODE -ne 0) { throw "Smoke test failed. Logs: az webapp log tail --resource-group $ResourceGroup --name $AppName" }
}
finally {
  Pop-Location
}
