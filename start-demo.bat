@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
if not exist node_modules\playwright-core (
  echo Installing one small package...
  call npm install || (echo npm install failed. Copy the error text above and send it to Claude. & pause & exit /b 1)
)
start "" cmd /c "timeout /t 3 >nul & start http://localhost:4000"
node demo\run-demo.js
pause
