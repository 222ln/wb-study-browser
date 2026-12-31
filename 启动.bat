@echo off
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo [ERROR] Electron not found. Please run: npm install
  pause
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" "."
