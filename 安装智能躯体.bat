@echo off
chcp 65001 >nul
title 安装智能躯体
cd /d "%~dp0"
echo.
echo   正在安装智能躯体……
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo   这台电脑还没有安装 Node.js（智能躯体需要它才能运行）。
  echo   即将打开下载页面，安装 LTS 版本后再双击这个文件。
  start "" "https://nodejs.org/zh-cn"
  pause
  exit /b 1
)
for /f "tokens=1 delims=v." %%v in ('node -v') do set NODEMAJ=%%v
if %NODEMAJ% LSS 22 (
  echo   Node.js 版本太旧（需要 22 或更新），请到 https://nodejs.org/zh-cn 安装新版后再试。
  pause
  exit /b 1
)
if not exist node_modules (
  echo   第一次安装，正在下载需要的组件，可能要一两分钟……
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo   组件下载失败，请检查网络后再双击这个文件。
    pause
    exit /b 1
  )
)
powershell -NoProfile -ExecutionPolicy Bypass -File "desktop\windows\install.ps1" -Root "%~dp0."
if errorlevel 1 (
  pause
  exit /b 1
)
echo.
echo   安装好了。桌面上和开始菜单里都有「智能躯体」，以后双击它就能打开。
echo   现在帮你打开……
wscript.exe "%~dp0desktop\windows\start.vbs"
ping -n 4 127.0.0.1 >nul
