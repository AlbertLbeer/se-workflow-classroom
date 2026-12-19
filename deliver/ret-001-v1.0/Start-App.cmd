@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js，请先安装 Node.js 24 或更高版本。
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -v') do set NODE_MAJOR=%%v
set NODE_MAJOR=%NODE_MAJOR:v=%
if %NODE_MAJOR% LSS 24 (
  echo 当前 Node.js 版本过低（需 ^>= 24），请升级后重试。
  node -v
  pause
  exit /b 1
)

if not exist node_modules (
  echo 请先在本目录运行 npm ci 安装依赖。
  pause
  exit /b 1
)

if "%RET_PORT%"=="" set RET_PORT=8799
if "%DEMO_CONTROLS%"=="" set DEMO_CONTROLS=1

node start.mjs
if errorlevel 1 pause
