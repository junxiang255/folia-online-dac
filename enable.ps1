#Requires -Version 7
<#
    enable.ps1 - 把 online-dac-bridge 登记为「已启用」，并可选地重启 Folia。

    Folia 在运行时持有 mod-system.json 的内存副本，退出时会写回，
    所以必须先让它退出再改；本脚本会替你处理进程。

    用法：
        pwsh -File .\enable.ps1                    # 只写配置（Folia 必须已经退出）
        pwsh -File .\enable.ps1 -Force             # 关掉正在运行的 Folia，写配置
        pwsh -File .\enable.ps1 -Force -Restart    # 关掉 → 写配置 → 重新启动
#>
[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$Restart,
    [string]$FoliaExe = '',
    [string]$ModsDir = (Join-Path $env:APPDATA 'Folia\mods')
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

function Find-FoliaExe {
    param([string]$Hint)
    if ($Hint -and (Test-Path $Hint)) { return (Resolve-Path $Hint).Path }
    if ($env:FOLIA_EXE -and (Test-Path $env:FOLIA_EXE)) { return (Resolve-Path $env:FOLIA_EXE).Path }
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Folia\Folia.exe'),
        (Join-Path ${env:ProgramFiles} 'Folia\Folia.exe')
    )
    foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return (Resolve-Path $c).Path } }
    foreach ($hive in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
        $app = Get-ItemProperty $hive -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -match 'Folia' -and $_.InstallLocation } |
            Select-Object -First 1
        if ($app) {
            $exe = Join-Path $app.InstallLocation 'Folia.exe'
            if (Test-Path $exe) { return $exe }
        }
    }
    return $null
}

$running = @(Get-Process -Name Folia -ErrorAction SilentlyContinue)
# 记下正在运行的那份 Folia 的路径：关掉之后就用它再启动，省得猜安装位置。
$runningPath = $null
if ($running.Count -gt 0) {
    $first = $running | Select-Object -First 1
    try { if ($first.Path) { $runningPath = $first.Path } } catch { }
}
if ($running.Count -gt 0) {
    if (-not $Force) {
        Write-Host "Folia 正在运行（$($running.Count) 个进程）。" -ForegroundColor Yellow
        Write-Host "它退出时会把内存里的模组配置写回，覆盖这次改动。" -ForegroundColor Yellow
        Write-Host "请先退出 Folia，或加 -Force 让脚本替你关（会中断正在播放的音乐）。" -ForegroundColor Yellow
        exit 1
    }
    Write-Host "正在让 Folia 退出 ..." -ForegroundColor Cyan
    foreach ($p in $running) { try { $null = $p.CloseMainWindow() } catch { } }
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline -and @(Get-Process -Name Folia -ErrorAction SilentlyContinue).Count -gt 0) {
        Start-Sleep -Milliseconds 300
    }
    $left = @(Get-Process -Name Folia -ErrorAction SilentlyContinue)
    if ($left.Count -gt 0) {
        Write-Host "窗口没有正常关闭，强制结束剩余进程 ..." -ForegroundColor DarkYellow
        $left | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 800
    }
}

$exe = Find-FoliaExe -Hint $FoliaExe
if (-not $exe -and $runningPath) { $exe = $runningPath }

$enableScript = Join-Path $root 'tools\enable-mod.cjs'
node $enableScript --mods $ModsDir
if ($LASTEXITCODE -ne 0) { throw "写入模组配置失败（exit $LASTEXITCODE）" }

if ($Restart) {
    if (-not $exe) { Write-Host "找不到 Folia.exe，请手动启动。" -ForegroundColor Yellow; exit 0 }
    Write-Host "重新启动 Folia: $exe" -ForegroundColor Cyan
    Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
}

Write-Host ""
Write-Host "完成。播一首在线歌，播放器面板会多出「在线直通」页。" -ForegroundColor Green
Write-Host "先确认只听到一遍声音；若两遍，去 设置 → 模组 → 在线直通桥 把「Web 引擎让位方式」换成下一档。" -ForegroundColor Green
