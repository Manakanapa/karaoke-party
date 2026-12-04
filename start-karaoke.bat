@echo off
REM One-click launch for Karaoke Party
cd /d "%~dp0"

if not exist node_modules (
  echo Installing dependencies...
  call npm install --omit=dev
)

start "Karaoke Server" cmd /k node server.js

REM Give the server a moment to start
timeout /t 2 /nobreak >nul

REM Open the TV page fullscreen. Alt+F4 exits kiosk mode.
REM If the TV is a second display, add --window-position=1920,0
start chrome --kiosk --autoplay-policy=no-user-gesture-required http://localhost:3000/display
