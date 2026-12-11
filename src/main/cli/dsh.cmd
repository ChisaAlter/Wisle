@echo off
setlocal DisableDelayedExpansion
for %%I in ("%~dp0..\..\..") do set "RESOURCES=%%~fI"
for %%I in ("%RESOURCES%\..\Wisle.exe") do set "ELECTRON_BIN=%%~fI"
if exist "%ELECTRON_BIN%" goto :run_electron
set "NODE_BIN=%RESOURCES%\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE_BIN%" set "NODE_BIN=%RESOURCES%\node.exe"
if not exist "%NODE_BIN%" (
  echo Wisle CLI: bundled Node binary was not found under %RESOURCES% 1>&2
  exit /b 1
)
"%NODE_BIN%" "%RESOURCES%\runtime\cli\dsh-cli-shim.mjs" "%RESOURCES%" %*
exit /b %errorlevel%

:run_electron
set "ELECTRON_RUN_AS_NODE=1"
set "DSH_DESKTOP_NODE_EXECUTABLE=%ELECTRON_BIN%"
"%ELECTRON_BIN%" --expose-internals "%RESOURCES%\runtime\cli\dsh-cli-shim.mjs" "%RESOURCES%" %*
exit /b %errorlevel%
