@echo off
setlocal DisableDelayedExpansion
for %%I in ("%~dp0..\..\..") do set "RESOURCES=%%~fI"
set "NODE_BIN=%RESOURCES%\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE_BIN%" set "NODE_BIN=%RESOURCES%\node.exe"
if not exist "%NODE_BIN%" (
  echo Wisle CLI: bundled Node binary was not found under %RESOURCES% 1>&2
  exit /b 1
)
"%NODE_BIN%" "%RESOURCES%\runtime\cli\dsh-cli-shim.mjs" "%RESOURCES%" %*
exit /b %errorlevel%
