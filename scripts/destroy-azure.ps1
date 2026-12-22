#Requires -Version 5.1
<#
.SYNOPSIS
Deletes the Azure resource group created by deploy-azure.ps1 (plan, web app and
everything else inside it). Run after the evaluation to stop charges.

.DESCRIPTION
Lists what is in the group, then asks you to type the group name to confirm unless
-Force is given. The database behind DATABASE_URL is not in this group unless you
put it there; delete it separately if you no longer need it.

.EXAMPLE
.\scripts\destroy-azure.ps1 -ResourceGroup twiggy-genie-rg
#>
param(
  [Parameter(Mandatory = $true)][string]$ResourceGroup,
  [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'The Azure CLI (az) is not installed or not on PATH.'
}

function Invoke-Az([string[]]$AzArgs) {
  Write-Host "> az $($AzArgs -join ' ')"
  & az @AzArgs
  if ($LASTEXITCODE -ne 0) { throw "az $($AzArgs[0..1] -join ' ') failed (exit $LASTEXITCODE)" }
}

Write-Host "> az account show --query name --output tsv"
$subscription = & az account show --query name --output tsv
if ($LASTEXITCODE -ne 0) { throw 'Not signed in to Azure. Run: az login' }
Write-Host "subscription: $subscription"

Write-Host "> az group exists --name $ResourceGroup"
$exists = & az group exists --name $ResourceGroup
if ($LASTEXITCODE -ne 0) { throw 'az group exists failed.' }
if ($exists -ne 'true') {
  Write-Host "Resource group '$ResourceGroup' does not exist; nothing to delete."
  return
}

Invoke-Az @('resource', 'list', '--resource-group', $ResourceGroup, '--query', '[].{name:name, type:type}', '--output', 'table')

if (-not $Force) {
  $answer = Read-Host "Type the resource group name ($ResourceGroup) to delete it and everything above"
  if ($answer -cne $ResourceGroup) {
    Write-Host 'Names did not match; nothing deleted.'
    return
  }
}

Invoke-Az @('group', 'delete', '--name', $ResourceGroup, '--yes', '--output', 'none')
Write-Host "Deleted resource group '$ResourceGroup'."
