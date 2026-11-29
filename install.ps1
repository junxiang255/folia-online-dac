#Requires -Version 7
<#
    install.ps1 - deploy the online-dac-bridge mod into Folia's mods folder.

    Usage:
        pwsh -File .\install.ps1
        pwsh -File .\install.ps1 -ModsDir "D:\Folia\mods"
#>
[CmdletBinding()]
param(
    [string]$ModsDir = (Join-Path $env:APPDATA 'Folia\mods')
)

$ErrorActionPreference = 'Stop'

$modId = 'online-dac-bridge'
$source = Join-Path $PSScriptRoot "mods\$modId"
$target = Join-Path $ModsDir $modId

if (-not (Test-Path $source)) { throw "mod source not found: $source" }
if (-not (Test-Path $ModsDir)) { throw "Folia mods folder not found: $ModsDir (is Folia installed?)" }

if (Test-Path $target) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backup = "$target.bak-$stamp"
    Move-Item -LiteralPath $target -Destination $backup
    Write-Host "previous version moved to: $backup" -ForegroundColor DarkYellow
}

New-Item -ItemType Directory -Path $target | Out-Null
Copy-Item -Path (Join-Path $source '*') -Destination $target -Recurse -Force

$manifest = Get-Content (Join-Path $target 'mod.json') -Raw | ConvertFrom-Json
Write-Host ""
Write-Host "installed $($manifest.name) v$($manifest.version) -> $target" -ForegroundColor Green
Write-Host ""
Write-Host "next steps:" -ForegroundColor Cyan
Write-Host "  1. open Folia -> Settings -> Mods"
Write-Host "  2. expand 'online-dac-bridge' (在线直通桥) and switch it on"
Write-Host "  3. play an online song; the player panel gains an 'online-dac-bridge' tab"
Write-Host ""
Write-Host "if Folia is running now, restart it (or toggle the mod off/on) so the client entry reloads."
