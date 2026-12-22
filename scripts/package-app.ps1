#Requires -Version 5.1
<#
.SYNOPSIS
Builds the app and writes a deployable zip (host-neutral).

.DESCRIPTION
Runs typecheck and a clean build, then stages dist/, drizzle/, package.json,
package-lock.json and production-only node_modules, and zips them with forward-slash
entry names so the archive extracts correctly on Linux. Source, tests, data/ and .env
are never included. Every dependency is pure JavaScript, so node_modules installed on
Windows runs on Linux.

Start the packaged app with: npm run start:prod   (migrate, then serve)

.PARAMETER OutFile
Where to write the zip. Default: .deploy\app.zip (gitignored).
#>
param(
  [string]$OutFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $OutFile) { $OutFile = Join-Path $root '.deploy\app.zip' }
$deployDir = Split-Path -Parent $OutFile
$staging = Join-Path $root '.deploy\app'

function Invoke-Npm([string[]]$NpmArgs) {
  Write-Host "> npm $($NpmArgs -join ' ')"
  & npm @NpmArgs
  if ($LASTEXITCODE -ne 0) { throw "npm $($NpmArgs -join ' ') failed (exit $LASTEXITCODE)" }
}

Push-Location $root
try {
  Invoke-Npm @('run', 'typecheck')
  if (Test-Path -LiteralPath 'dist') { Remove-Item -LiteralPath 'dist' -Recurse -Force }
  Invoke-Npm @('run', 'build')

  if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $staging | Out-Null
  New-Item -ItemType Directory -Force -Path $deployDir | Out-Null
  Copy-Item -LiteralPath 'dist', 'drizzle' -Destination $staging -Recurse
  Copy-Item -LiteralPath 'package.json', 'package-lock.json' -Destination $staging
}
finally {
  Pop-Location
}

Push-Location $staging
try {
  Invoke-Npm @('ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund')
}
finally {
  Pop-Location
}

if (Test-Path -LiteralPath $OutFile) { Remove-Item -LiteralPath $OutFile -Force }
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($OutFile, [System.IO.Compression.ZipArchiveMode]::Create)
$count = 0
try {
  foreach ($file in Get-ChildItem -LiteralPath $staging -Recurse -File -Force) {
    $entryName = $file.FullName.Substring($staging.Length + 1).Replace('\', '/')
    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $zip, $file.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Optimal)
    $count++
  }
}
finally {
  $zip.Dispose()
}

$sizeMb = [math]::Round((Get-Item -LiteralPath $OutFile).Length / 1MB, 1)
Write-Host "package ready: $OutFile ($count files, $sizeMb MB)"
