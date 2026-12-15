@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "SE_WORKFLOW_PORT=8766"
call Start.cmd
