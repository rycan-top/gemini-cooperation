<#
.SYNOPSIS
  Start Gemini Cooperation (cooperation-only mode) on Windows.

.DESCRIPTION
  Checks Node.js >= 22.5 (required for the built-in node:sqlite),
  installs production dependencies on first run, starts the local
  cooperation web UI on http://127.0.0.1:3848/cooperation and opens
  it in the default browser. All data stays on this machine
  (%USERPROFILE%\.gemini-cooperation). Press Ctrl+C to stop.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\start-windows.ps1
  .\start-windows.ps1 -Port 3848 -NoBrowser
#>
param(
    [int]$Port = 3848,
    [switch]$NoBrowser,
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

function Fail($Message) {
    Write-Host "[gemini-cooperation] $Message" -ForegroundColor Red
    exit 1
}

# --- 1. Node.js >= 22.5 -------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Fail "Node.js not found. Install Node.js 22 LTS or newer from https://nodejs.org/ and retry."
}
$nodeVersionRaw = (& node -p "process.versions.node").Trim()
$parts = $nodeVersionRaw.Split(".")
$major = [int]$parts[0]
$minor = [int]$parts[1]
if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 5)) {
    Fail "Node.js >= 22.5 is required (found $nodeVersionRaw). Upgrade from https://nodejs.org/ and retry."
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

# --- 3. Refuse to double-start on the same port -------------------------------
$url = "http://127.0.0.1:$Port/cooperation"
$healthUrl = "http://127.0.0.1:$Port/health"
try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
    if ($health.ok) {
        Write-Host "[gemini-cooperation] Already running at $url"
        if (-not $NoBrowser) { Start-Process $url }
        exit 0
    }
} catch {
    # Not running yet; continue to start it.
}

# --- 4. Open the browser once the server answers /health ----------------------
if (-not $NoBrowser) {
    $opener = Start-Job -ScriptBlock {
        param($HealthUrl, $Url)
        for ($i = 0; $i -lt 60; $i++) {
            try {
                $h = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
                if ($h.ok) { Start-Process $Url; return }
            } catch { Start-Sleep -Milliseconds 500 }
        }
    } -ArgumentList $healthUrl, $url
}

# --- 5. Run the cooperation-only server in the foreground ---------------------
Write-Host "[gemini-cooperation] Starting cooperation-only mode at $url (Ctrl+C to stop)"
Write-Host "[gemini-cooperation] Data directory: $env:USERPROFILE\.gemini-cooperation"
& node "src\index.js" --cooperation-only --port $Port
exit $LASTEXITCODE
