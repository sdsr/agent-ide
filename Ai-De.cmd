@echo off
rem Ai-De launcher: installs and builds when needed, then starts the local server hidden. The server opens an Edge app window.
cd /d "%~dp0"
if not exist "node_modules" (
  echo Installing dependencies...
  call npm ci --no-audit --no-fund || exit /b 1
)
set "HEAD_SHA="
set "BUILT_SHA="
for /f "delims=" %%i in ('git rev-parse HEAD 2^>nul') do set "HEAD_SHA=%%i"
if exist "dist\BUILD_ID" set /p BUILT_SHA=<"dist\BUILD_ID"
if not exist "dist\server.js" goto build
if defined HEAD_SHA if not "%HEAD_SHA%"=="%BUILT_SHA%" goto build
goto run
:build
echo Building...
call npm run build || exit /b 1
:run
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath node -ArgumentList '\"%~dp0dist\server.js\"' -WorkingDirectory '%~dp0' -WindowStyle Hidden"
