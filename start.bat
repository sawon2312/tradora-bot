@echo off
chcp 65001 >nul
title TRADORA Live Helpline Bot
cd /d "%~dp0"
echo Starting TRADORA Live Helpline Bot...
node src/index.js
pause
