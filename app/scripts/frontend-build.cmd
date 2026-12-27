@echo off
setlocal
set "NODE_EXE="
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_EXE=node"
)
if not defined NODE_EXE (
  echo Node.js not found. Install Node 24.16+ and ensure it is on PATH. 1>&2
  exit /b 1
)
"%NODE_EXE%" "%~dp0..\node_modules\typescript\bin\tsc" --noEmit
if errorlevel 1 exit /b %ERRORLEVEL%
"%NODE_EXE%" "%~dp0..\node_modules\vite\bin\vite.js" build
exit /b %ERRORLEVEL%
