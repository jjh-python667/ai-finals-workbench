@echo off
chcp 65001 >nul
setlocal DisableDelayedExpansion

set "STUDY_ROOT=%~dp0"
if "%STUDY_ROOT:~-1%"=="\" set "STUDY_ROOT=%STUDY_ROOT:~0,-1%"
set "PORT=18777"
set "URL=http://127.0.0.1:%PORT%"
set "HEALTH_URL=%URL%/api/health"

node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)" >nul 2>nul
if errorlevel 1 (
    echo [错误] 请先安装 Node.js 20+ 后重试。
    pause
    exit /b 1
)

node "%STUDY_ROOT%\app\scripts\check-service.mjs" "%HEALTH_URL%" "%STUDY_ROOT%" 1
if not errorlevel 1 (
    echo [AI 期末冲刺工作台] 服务已在运行，正在打开浏览器...
    start "" "%URL%"
    exit /b 0
)

echo [AI 期末冲刺工作台] 正在启动本地 FSRS-5 服务 (%URL%)...
start "AI期末冲刺工作台服务" /min /D "%STUDY_ROOT%" node app\server.mjs --port %PORT% --study-root "%STUDY_ROOT%" --no-open

node "%STUDY_ROOT%\app\scripts\check-service.mjs" "%HEALTH_URL%" "%STUDY_ROOT%" 30
if errorlevel 1 (
    echo [错误] 未能连接本目录的工作台，请检查端口 %PORT% 是否被占用，或查看服务窗口。
    pause
    exit /b 1
)
start "" "%URL%"
exit /b 0
