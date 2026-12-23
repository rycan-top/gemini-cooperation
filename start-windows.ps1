<#
.SYNOPSIS
  Start Gemini Cooperation on Windows (Standalone App Window + optional MCP Server).

.DESCRIPTION
  Checks Node.js >= 22.5 (required for built-in node:sqlite), installs production
  dependencies on first run, starts the local Cooperation UI on :3848 (and optionally
  the OAuth/HTTP MCP Server on :3847), and opens a clean Edge/Chrome standalone
  App Window (fallback: default browser). All data stays local under
  %USERPROFILE%\.gemini-cooperation.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start-windows.ps1
  .\start-windows.ps1 -Mcp
  .\start-windows.ps1 -Mode oauth -Background
  .\start-windows.ps1 -Port 3848 -NoAppWindow
#>
param(
    [int]$Port = 3848,
    [int]$McpPort = 3847,
    [ValidateSet("auto", "cooperation", "oauth", "http")]
    [string]$Mode = "auto",
    [switch]$Mcp,
    [switch]$NoBrowser,
    [switch]$NoAppWindow,
    [switch]$Background,
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

function Fail($Message) {
    Write-Host "[gemini-cooperation] $Message" -ForegroundColor Red
    exit 1
}

function Find-ChromiumBrowser {
    $candidates = @(
        (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
        (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
        (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    ) | Where-Object { $_ -and (Test-Path $_) }
    if ($candidates.Count -gt 0) { return $candidates[0] }
    return $null
}

function Open-CooperationUi([string]$TargetUrl, [bool]$UseAppWindow) {
    if ($UseAppWindow) {
        $browser = Find-ChromiumBrowser
        if ($browser) {
            Start-Process -FilePath $browser -ArgumentList "--app=$TargetUrl", "--window-size=1120,760"
            return
        }
    }
    Start-Process $TargetUrl
}

# --- 1. Node.js >= 22.5 -------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Fail "Node.js not found. Install Node.js 22 LTS (winget install OpenJS.NodeJS.LTS) and retry."
}
$nodeVersionRaw = (& node -p "process.versions.node").Trim()
$parts = $nodeVersionRaw.Split(".")
$major = [int]$parts[0]
$minor = [int]$parts[1]
if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 5)) {
    Fail "Node.js >= 22.5 is required (found $nodeVersionRaw). Upgrade via winget install OpenJS.NodeJS.LTS and retry."
}
Write-Host "[gemini-cooperation] Node.js $nodeVersionRaw OK"

# --- 2. Dependencies (first run only) -----------------------------------------
if (-not $SkipInstall -and -not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
    $npm = Get-Command npm -ErrorAction SilentlyContinue
    if (-not $npm) {
        Fail "npm not found but node_modules is missing. Reinstall Node.js (includes npm) and retry."
    }
    Write-Host "[gemini-cooperation] Installing dependencies (first run)..."
    & npm install --omit=dev --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { Fail "npm install failed with exit code $LASTEXITCODE." }
}

# --- 3. Resolve launch mode (auto respects mcp_enabled setting in SQLite) -----
$effectiveMode = $Mode
if ($Mcp -and $effectiveMode -eq "auto") {
    $effectiveMode = "oauth"
} elseif ($effectiveMode -eq "auto") {
    try {
        $mcpFlag = (& node -e "import('./src/cooperation/db_sync.js').then(m => { console.log(m.getSetting('mcp_enabled', '0') === '1' ? '1' : '0'); }).catch(() => console.log('0'))").Trim()
        if ($mcpFlag -eq "1") { $effectiveMode = "oauth" } else { $effectiveMode = "cooperation" }
    } catch {
        $effectiveMode = "cooperation"
    }
}

$nodeArgs = switch ($effectiveMode) {
    "oauth" { @("src\index.js", "--oauth", "--port", "$McpPort", "--local-port", "$Port") }
    "http"  { @("src\index.js", "--http", "--port", "$McpPort", "--local-port", "$Port") }
    default { @("src\index.js", "--cooperation-only", "--port", "$Port") }
}

# --- 4. Refuse to double-start on the same port -------------------------------
$url = "http://127.0.0.1:$Port/cooperation"
$healthUrl = "http://127.0.0.1:$Port/health"
try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
    if ($health.ok) {
        Write-Host "[gemini-cooperation] Already running at $url"
        if (-not $NoBrowser) { Open-CooperationUi $url (-not $NoAppWindow) }
        exit 0
    }
} catch {
    # Not running yet; continue to start it.
}

$useAppWin = -not $NoAppWindow

# --- 5. Background or Foreground startup --------------------------------------
if ($Background) {
    $logDir = Join-Path $env:USERPROFILE ".gemini-cooperation\logs"
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $outLog = Join-Path $logDir "windows-server.log"
    $errLog = Join-Path $logDir "windows-server.err.log"
    Start-Process -FilePath $node.Source -ArgumentList $nodeArgs -WorkingDirectory $RepoRoot -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    Write-Host "[gemini-cooperation] Started in background ($effectiveMode mode). Logs: $outLog"
    if (-not $NoBrowser) {
        for ($i = 0; $i -lt 40; $i++) {
            try {
                $h = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
                if ($h.ok) { Open-CooperationUi $url $useAppWin; break }
            } catch { Start-Sleep -Milliseconds 400 }
        }
    }
    exit 0
}

if (-not $NoBrowser) {
    $browserPath = if ($useAppWin) { Find-ChromiumBrowser } else { $null }
    $null = Start-Job -ScriptBlock {
        param($HealthUrl, $Url, $BrowserPath)
        for ($i = 0; $i -lt 60; $i++) {
            try {
                $h = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
                if ($h.ok) {
                    if ($BrowserPath) {
                        Start-Process -FilePath $BrowserPath -ArgumentList "--app=$Url", "--window-size=1120,760"
                    } else {
                        Start-Process $Url
                    }
                    return
                }
            } catch { Start-Sleep -Milliseconds 400 }
        }
    } -ArgumentList $healthUrl, $url, $browserPath
}

Write-Host "[gemini-cooperation] Starting $effectiveMode mode at $url (Ctrl+C to stop)"
if ($effectiveMode -ne "cooperation") {
    Write-Host "[gemini-cooperation] MCP Server listening on http://127.0.0.1:$McpPort"
}
Write-Host "[gemini-cooperation] Data directory: $env:USERPROFILE\.gemini-cooperation"
& node @nodeArgs
exit $LASTEXITCODE
