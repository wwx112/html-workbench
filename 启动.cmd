@echo off
cd /d "%~dp0"
if not exist node_modules\parse5\package.json goto install
if not exist node_modules\prismjs\package.json goto install
if not exist node_modules\@phosphor-icons\core\package.json goto install
goto launch
:install
(
  call npm.cmd ci --no-audit --no-fund
  if errorlevel 1 goto failed
)
:launch
node server.mjs "%~1"
:failed
pause
