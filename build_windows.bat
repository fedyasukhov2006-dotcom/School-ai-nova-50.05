@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo       School AI 50.0 ULTIMATE - Windows EXE
echo ============================================
echo.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установи Node.js 22.13.1 или новее.
  echo https://nodejs.org/
  pause
  exit /b 1
)
echo [1/3] Установка зависимостей...
call npm install --no-audit --no-fund
if errorlevel 1 goto failed
echo.
echo [2/3] Сборка установщика Windows x64...
call npm run dist:win
if errorlevel 1 goto failed
echo.
echo [3/3] Готово! Ищи установщик в папке release.
explorer "%~dp0release"
pause
exit /b 0
:failed
echo.
echo Сборка завершилась с ошибкой. Скопируй журнал ошибки (без секретов) и пришли его.
pause
exit /b 1
