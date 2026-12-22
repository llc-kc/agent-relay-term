@echo off
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\Agent Relay Term.exe" "%~dp0relay.cjs" %*
exit /b %ERRORLEVEL%
