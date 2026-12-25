@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title ClassFlow 2.0 - Keep this window open during class (Ctrl+C to stop)

set "NODE_EXE="
if exist "runtime\node.exe" set "NODE_EXE=runtime\node.exe"
if not defined NODE_EXE (
  where node >nul 2>nul && set "NODE_EXE=node"
)
if not defined NODE_EXE (
  echo Node.js not found. Install Node.js 22.5+ or put node.exe into 05-\runtime\.
  pause
  exit /b 1
)

if not defined OPEN_BROWSER set "OPEN_BROWSER=1"
"%NODE_EXE%" tools\launch.mjs
if errorlevel 1 (
  echo.
  echo Server failed to start. See messages above.
  pause
)
