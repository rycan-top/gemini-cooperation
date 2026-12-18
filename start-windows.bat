@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"
title Gemini Cooperation (Windows)

rem Gemini Cooperation - Windows launcher (cooperation-only mode).
rem Checks Node.js >= 22.5, installs dependencies on first run,
rem starts http://127.0.0.1:3848/cooperation and opens the browser.
rem All data stays local: %USERPROFILE%\.gemini-cooperation
rem Press Ctrl+C to stop.

where node >nul 2>nul
if errorlevel 1 (
  echo [gemini-cooperation] Node.js not found.
  echo Install Node.js 22 LTS or newer from https://nodejs.org/ and retry.
  pause
  exit /b 1
)

node -e "const [a,b]=process.versions.node.split('.').map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)"
if errorlevel 1 (
  echo [gemini-cooperation] Node.js ^>= 22.5 is required.
  for /f "delims=" %%v in ('node -v') do echo Found: %%v
  echo Upgrade from https://nodejs.org/ and retry.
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

rem Open the browser shortly after the server starts listening.
start "" /min powershell -NoProfile -Command "Start-Sleep -Seconds 2; Start-Process '%GC_URL%'"

echo [gemini-cooperation] Starting cooperation-only mode at %GC_URL% (Ctrl+C to stop)
echo [gemini-cooperation] Data directory: %USERPROFILE%\.gemini-cooperation
node src\index.js --cooperation-only --port %GC_PORT%
set "GC_EXIT=%ERRORLEVEL%"
if not "%GC_EXIT%"=="0" (
  echo [gemini-cooperation] Server exited with code %GC_EXIT%.
  pause
)
exit /b %GC_EXIT%
