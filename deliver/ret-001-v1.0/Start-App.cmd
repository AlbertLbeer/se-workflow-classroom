@echo off
setlocal
cd /d "%~dp0"
if not exist node_modules (
  echo 请先在本目录运行 npm ci 安装依赖。
  pause
  exit /b 1
)
node start.mjs
if errorlevel 1 pause
