@echo off
chcp 65001 >nul
cd /d "%~dp0"
set NODE_USE_ENV_PROXY=1
node --use-env-proxy radar.mjs %*
echo.
pause
