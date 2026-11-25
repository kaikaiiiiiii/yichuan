@echo off
rem Yichuan launcher for the unpackaged GUI (no installer, no asar).
rem
rem   yichuan.bat              build, then open the desktop app
rem   yichuan.bat --minimized  build, then start hidden in the tray
rem   yichuan.bat debug        build, then run in this console (see main-process logs)
rem   yichuan.bat dev          electron-vite dev server (hot reload)
rem
rem Requires Node.js 22.12+ and a first-run `npm install` (this script does it).
setlocal EnableExtensions
set "ROOT=%~dp0"
set "APP=%ROOT%app"

rem Some shells (including the harness that built this repo) export
rem ELECTRON_RUN_AS_NODE=1, which turns Electron into plain Node and makes the
rem GUI fail with "electron.app is undefined". Always clear it for the app.
set "ELECTRON_RUN_AS_NODE="

if not exist "%APP%\package.json" (
  echo [yichuan] Cannot find "%APP%\package.json".
  echo [yichuan] Keep yichuan.bat in the repository root, next to the app folder.
  goto :fail
)

where node >nul 2>nul
if errorlevel 1 (
  echo [yichuan] Node.js was not found in PATH. Install Node.js 22.12 or newer.
  goto :fail
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [yichuan] npm was not found in PATH.
  goto :fail
)

pushd "%APP%" || goto :fail

if not exist "node_modules\electron\package.json" (
  echo [yichuan] Installing dependencies ^(first run, this may take a few minutes^)...
  call npm install --no-audit --no-fund
  if errorlevel 1 goto :failpop
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [yichuan] Electron binary is missing; downloading it now...
  node "node_modules\electron\install.js"
  if errorlevel 1 goto :failpop
)

set "MODE=run"
if /i "%~1"=="dev" set "MODE=dev"
if /i "%~1"=="debug" set "MODE=debug"

if "%MODE%"=="dev" goto :dev
if "%MODE%"=="debug" goto :debug

echo [yichuan] Building the unpackaged app...
call npm run build
if errorlevel 1 goto :failpop

echo [yichuan] Starting Yichuan...
start "" "node_modules\electron\dist\electron.exe" . %*
popd
exit /b 0

:dev
echo [yichuan] Starting dev mode ^(Vite + Electron^)...
call npm run dev
set "CODE=%ERRORLEVEL%"
popd
exit /b %CODE%

:debug
echo [yichuan] Building the unpackaged app...
call npm run build
if errorlevel 1 goto :failpop
echo [yichuan] Starting Yichuan in this console...
"node_modules\electron\dist\electron.exe" .
set "CODE=%ERRORLEVEL%"
popd
exit /b %CODE%

:failpop
popd
:fail
echo [yichuan] Failed. Read the output above.
if "%MODE%"=="dev" exit /b 1
pause
exit /b 1
