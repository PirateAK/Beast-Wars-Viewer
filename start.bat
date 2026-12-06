@echo off
title Beast Wars Viewer
cd /d "%~dp0"

where uv >nul 2>nul
if errorlevel 1 (
    echo uv was not found on this PC.
    echo Install it with:  pip install uv
    echo Then run this file again.
    pause
    exit /b 1
)

if not exist ".env" (
    echo No .env file found in this folder.
    echo Copy env.txt into this folder and rename it to .env.
    pause
    exit /b 1
)

echo Preparing dependencies...
uv sync
if errorlevel 1 (
    echo uv sync failed - see the message above.
    pause
    exit /b 1
)

echo.
echo  Beast Wars Viewer
echo  -----------------
echo  This PC : http://localhost:8000
echo  Phone   : http://[PC-IPv4]:8000  (same Wi-Fi)
echo.
echo  This PC's IPv4 addresses:
ipconfig | findstr /C:"IPv4"
echo.
echo Starting the server - leave this window open.
echo To stop: press Ctrl+C, then Y.
echo.

:runserver
start "" /min cmd /c "timeout /t 3 /nobreak >nul & start "" http://localhost:8000"
uv run uvicorn main:app --host 0.0.0.0 --port 8000
if errorlevel 1 (
    echo.
    echo The server exited with an error. Restarting in 5 seconds...
    echo Press Ctrl+C to stop for real.
    timeout /t 5 /nobreak >nul
    goto runserver
)

echo.
echo Server stopped.
pause
