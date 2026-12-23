<#
.SYNOPSIS
  One-click Windows installer for Gemini Cooperation.

.DESCRIPTION
  1. Verifies Node.js >= 22.5 (guides winget install if missing).
  2. Installs production dependencies.
  3. Creates Desktop & Start Menu shortcuts (standalone App Window + MCP mode).
  4. Optionally registers login auto-start (-AutoStart).
  5. Prints the exact Chrome/Edge extension path for Gemini Web quota & queue sync.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1
  powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 -AutoStart -LaunchNow
#>
param(
    [switch]$AutoStart,
    [switch]$LaunchNow,
    [switch]$Mcp
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $RepoRoot

function Fail($Message) {
    Write-Host "[install-windows] $Message" -ForegroundColor Red
    exit 1
}

Write-Host "=== Gemini Cooperation · Windows 一键安装 ===" -ForegroundColor Cyan

# 1. Node.js >= 22.5 check
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Fail "未检测到 Node.js。请先在终端运行：winget install OpenJS.NodeJS.LTS  安装后重新打开终端再执行本脚本。"
}
$verRaw = (& node -p "process.versions.node").Trim()
$parts = $verRaw.Split(".")
if ([int]$parts[0] -lt 22 -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -lt 5)) {
    Fail "需要 Node.js >= 22.5（当前为 $verRaw）。请运行：winget install OpenJS.NodeJS.LTS"
}
Write-Host "[OK] Node.js $verRaw" -ForegroundColor Green

# 2. Install production deps
if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    Write-Host "[..] 正在安装依赖..."
    & npm install --omit=dev --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { Fail "npm install 失败（退出码 $LASTEXITCODE）。" }
}
Write-Host "[OK] 依赖就绪" -ForegroundColor Green

# 3. Create Desktop & Start Menu shortcuts using Windows Script Host
$startPs1 = Join-Path $RepoRoot "start-windows.ps1"
$wsh = New-Object -ComObject WScript.Shell

function New-GcShortcut([string]$LnkPath, [string]$Args, [string]$Desc) {
    $dir = Split-Path -Parent $LnkPath
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $sc = $wsh.CreateShortcut($LnkPath)
    $sc.TargetPath = "powershell.exe"
    $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startPs1`" $Args"
    $sc.WorkingDirectory = $RepoRoot
    $sc.Description = $Desc
    $sc.WindowStyle = 7 # Minimized
    $sc.Save()
}

$desktopDir = [Environment]::GetFolderPath("Desktop")
$startMenuDir = Join-Path ([Environment]::GetFolderPath("Programs")) "Gemini Cooperation"
$defaultArgs = if ($Mcp) { "-Mode oauth -Background" } else { "-Mode auto -Background" }

New-GcShortcut (Join-Path $desktopDir "Gemini Cooperation.lnk") $defaultArgs "Gemini Cooperation 协作面板（独立应用窗口）"
New-GcShortcut (Join-Path $startMenuDir "Gemini Cooperation.lnk") $defaultArgs "Gemini Cooperation 协作面板（独立应用窗口）"
New-GcShortcut (Join-Path $startMenuDir "Gemini Cooperation (MCP).lnk") "-Mode oauth -Background" "Gemini Cooperation + 本地 MCP Server (:3847)"
Write-Host "[OK] 已创建桌面与开始菜单快捷方式：Gemini Cooperation" -ForegroundColor Green

# 4. Optional login auto-start
if ($AutoStart) {
    $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    $cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startPs1`" $defaultArgs -NoBrowser"
    Set-ItemProperty -Path $runKey -Name "GeminiCooperation" -Value $cmd
    Write-Host "[OK] 已开启开机自启（后台服务模式）" -ForegroundColor Green
}

# 5. Summary & Chrome/Edge extension path
$extPath = Join-Path $RepoRoot "extensions\gemini-web-bridge"
Write-Host ""
Write-Host "安装完成！Windows 使用说明：" -ForegroundColor Cyan
Write-Host "  • 启动方式：双击桌面「Gemini Cooperation」快捷方式（将以独立应用窗口打开）"
Write-Host "  • 数据目录：$env:USERPROFILE\.gemini-cooperation"
Write-Host "  • Chrome / Edge 扩展目录（用于同步 Gemini 网页版额度与队列）："
Write-Host "    $extPath" -ForegroundColor Yellow
Write-Host "    （在 edge://extensions 或 chrome://extensions 开启开发者模式 -> 加载解压缩的扩展）"
Write-Host ""

if ($LaunchNow) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $startPs1 $defaultArgs.Split(" ")
}
