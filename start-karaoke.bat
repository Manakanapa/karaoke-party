@echo off
REM One-click launch for Karaoke Party
cd /d "%~dp0"

if not exist node_modules (
  echo Installing dependencies...
  call npm install --omit=dev
)

REM npm start = update the song catalogue (verbose), then run the server
start "Karaoke Server" cmd /k npm start

REM Wait until the server answers (the catalogue update runs first)
echo Waiting for the server to start...
:waitserver
timeout /t 1 /nobreak >nul
curl -s -o nul http://localhost:3000/display || goto waitserver

REM Open the TV page fullscreen. Alt+F4 exits kiosk mode.
REM If the TV is a second display, add --window-position=1920,0
start chrome --kiosk --autoplay-policy=no-user-gesture-required http://localhost:3000/display
