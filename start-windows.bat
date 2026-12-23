@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"
title Gemini Cooperation (Windows)

rem Gemini Cooperation - Windows one-click launcher.
rem Prefers start-windows.ps1 (standalone Edge/Chrome App Window + auto MCP mode);
rem falls back to direct Node.js launch if PowerShell is unavailable.

where powershell >nul 2>nul
if not errorlevel 1 (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-windows.ps1" %*
  set "GC_EXIT=%ERRORLEVEL%"
  if not "%GC_EXIT%"=="0" pause
  exit /b %GC_EXIT%
)

where node >nul 2>nul
if errorlevel 1 (
  echo [gemini-cooperation] Node.js not found.
  echo Install Node.js 22 LTS via: winget install OpenJS.NodeJS.LTS
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [gemini-cooperation] Installing dependencies ^(first run^)...
  call npm install --omit=dev --no-fund --no-audit
  if errorlevel 1 (
    echo [gemini-cooperation] npm install failed.
    pause
    exit /b 1
  )
)

set "GC_PORT=3848"
if not "%~1"=="" set "GC_PORT=%~1"
set "GC_URL=http://127.0.0.1:%GC_PORT%/cooperation"
echo [gemini-cooperation] Starting cooperation-only mode at %GC_URL% (Ctrl+C to stop)
node src\index.js --cooperation-only --port %GC_PORT%
set "GC_EXIT=%ERRORLEVEL%"
if not "%GC_EXIT%"=="0" pause
exit /b %GC_EXIT%
