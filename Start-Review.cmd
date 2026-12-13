@echo off
setlocal EnableExtensions
cd /d "%~dp0"
if errorlevel 1 (
  echo Failed to switch to script directory "%~dp0".
  exit /b 1
)
if not exist "case\review\cli.mjs" (
  echo Cannot find case\review\cli.mjs in "%CD%".
  exit /b 1
)
node -e "process.exit(parseInt(process.versions.node, 10) < 22 ? 1 : 0)" >nul 2>&1
if errorlevel 1 (
  echo Node.js 22 or newer is required.
  exit /b 1
)

set "REVIEW_META_FILE=%TEMP%\campus-review-%RANDOM%-%RANDOM%.env"
if exist "%REVIEW_META_FILE%" del /f /q "%REVIEW_META_FILE%" >nul 2>&1

node "case\review\cli.mjs" %*
set "NODE_EXIT=%ERRORLEVEL%"

set "SUMMARY_MD="
set "LEDGER_JSON="
if exist "%REVIEW_META_FILE%" (
  for /f "usebackq tokens=1* delims==" %%A in ("%REVIEW_META_FILE%") do (
    if "%%A"=="SUMMARY_MD" set "SUMMARY_MD=%%B"
    if "%%A"=="LEDGER_JSON" set "LEDGER_JSON=%%B"
  )
  del /f /q "%REVIEW_META_FILE%" >nul 2>&1
)

if defined SUMMARY_MD (
  if exist "%SUMMARY_MD%" (
    echo Opening summary: "%SUMMARY_MD%"
    start "" "%SUMMARY_MD%"
  ) else (
    echo Summary not found: "%SUMMARY_MD%"
  )
) else (
  echo Review record was not generated. Check case\records\review\.
)

if defined LEDGER_JSON echo Ledger: "%LEDGER_JSON%"
exit /b %NODE_EXIT%
