@echo off
REM LogPulse: start the API (port 8000) and the dashboard (port 5173).
REM Prerequisites: .venv with requirements.txt installed, frontend\node_modules, Ollama running.
cd /d "%~dp0"
start "LogPulse API" cmd /k ".venv\Scripts\python -m uvicorn backend.main:app --port 8000"

REM wait until the API answers, so the dashboard does not log connection errors
echo Waiting for the LogPulse API...
set /a tries=0
:wait_api
set /a tries+=1
powershell -NoProfile -Command "try { Invoke-WebRequest http://127.0.0.1:8000/api/health -UseBasicParsing -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }" >nul 2>&1
if %errorlevel%==0 goto api_ready
if %tries% geq 60 (
  echo The API did not start. Check the "LogPulse API" window for the error.
  pause
  exit /b 1
)
timeout /t 1 >nul
goto wait_api

:api_ready
echo API ready.
start "LogPulse UI" cmd /k "cd frontend && npx vite --port 5173"
timeout /t 4 >nul
start "" http://localhost:5173
