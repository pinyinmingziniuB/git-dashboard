@echo off
chcp 65001 >nul
echo ========================================
echo          Git Dashboard 启动中...
echo ========================================
cd /d "%~dp0"
if not exist node_modules\nul (
    echo [1/2] 正在安装依赖...
    call npm install
)
echo [2/2] 启动服务器...
echo.
node server.js
pause
