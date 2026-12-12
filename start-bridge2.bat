@echo off
chcp 65001 > nul
cd /d "%~dp0"
title proman2 - Claude 브리지
node bridge/bridge.js --config bridge/config-proman2.json %*
pause
