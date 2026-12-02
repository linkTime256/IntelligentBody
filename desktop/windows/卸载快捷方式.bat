@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "desktop\windows\install.ps1" -Root "%~dp0." -Uninstall
pause
