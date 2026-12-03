@echo off
cd /d "%~dp0.."
node server.mjs
set "start_exit_code=%errorlevel%"
if "%start_exit_code%"=="0" exit /b 0
echo.
echo [ERROR] Task Pilot failed to start or stopped unexpectedly. Exit code: %start_exit_code%
echo Review the error above. Press any key to close this window.
pause >nul
exit /b %start_exit_code%
