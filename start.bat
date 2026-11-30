@echo off
chcp 65001 > nul
cd /d "%~dp0"
title 프로젝트 갤러리 서버
if not exist node_modules (
  echo [설치] 필요한 패키지를 설치합니다...
  call npm install --no-fund --no-audit
)
node --disable-warning=ExperimentalWarning server/index.js
pause
