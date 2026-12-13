@echo off
rem Yichuan launcher. Default mode is development (Vite + Electron, hot reload).
rem
rem   yichuan.bat                  dev mode: Vite + Electron with hot reload
rem   yichuan.bat dev              dev mode (same)
rem   yichuan.bat run              build, then open the unpackaged app
rem   yichuan.bat run --minimized  build, then start hidden in the tray
rem   yichuan.bat --minimized      build, then start hidden in the tray (run mode)
rem   yichuan.bat debug            build, then run in this console (main-process logs)
rem
rem Requires Node.js 22.12+ and a first-run `npm install` (this script does it).
setlocal EnableExtensions
set "ROOT=%~dp0"
set "APP=%ROOT%app"
rem Used by the failure path to decide whether to pause (dev keeps the console).
set "MODE=dev"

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

rem Default is dev; `run`/`debug` keep the build-then-start paths.
if /i "%~1"=="dev" set "MODE=dev"
if /i "%~1"=="run" set "MODE=run"
if /i "%~1"=="debug" set "MODE=debug"
if /i "%~1"=="--minimized" set "MODE=run"
rem Drop the mode word so Electron never receives it as an argument.
if /i "%~1"=="dev" shift
if /i "%~1"=="run" shift
if /i "%~1"=="debug" shift

if "%MODE%"=="dev" goto :dev
if "%MODE%"=="debug" goto :debug

echo [yichuan] Building the unpackaged app...
call npm run build
if errorlevel 1 goto :failpop

echo [yichuan] Starting Yichuan...
rem `%*` is not affected by `shift`, so forward the positional args explicitly
rem (this drops the mode word that was consumed above).
start "" "node_modules\electron\dist\electron.exe" . %1 %2 %3 %4 %5 %6 %7 %8 %9
popd
exit /b 0

:dev
echo [yichuan] Starting dev mode ^(Vite + Electron, hot reload^)...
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
