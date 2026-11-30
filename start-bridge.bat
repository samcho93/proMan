@echo off
chcp 65001 > nul
cd /d "%~dp0"
title 프로젝트 갤러리 - Claude 브리지
node bridge/bridge.js %*
pause
