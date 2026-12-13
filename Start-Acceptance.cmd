@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node scripts/acceptance.mjs
set "RESULT=%ERRORLEVEL%"
if not defined ACCEPT_NO_PAUSE pause
exit /b %RESULT%
