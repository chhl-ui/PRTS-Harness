@echo off
rem PRTS owner terminal launcher (machine-local paths).
rem Double-click this file, or run it from any terminal.
rem If your directories differ, edit the three lines below.

if not defined PRTS_DATA_ROOT set "PRTS_DATA_ROOT=C:\prts-data"
if not defined PRTS_WORKSPACE set "PRTS_WORKSPACE=C:\prts-workspace"
if not defined PRTS_CONFIG set "PRTS_CONFIG=%~dp0config\prts.yml"
if not defined PRTS_SANDBOX_BACKEND set "PRTS_SANDBOX_BACKEND=appcontainer"
if not defined PRTS_PRICE_INPUT_PER_M set "PRTS_PRICE_INPUT_PER_M=0.28"
if not defined PRTS_PRICE_OUTPUT_PER_M set "PRTS_PRICE_OUTPUT_PER_M=0.42"
if not defined PRTS_PRICE_CACHE_READ_PER_M set "PRTS_PRICE_CACHE_READ_PER_M=0.028"
if not defined PRTS_PRICE_CACHE_WRITE_PER_M set "PRTS_PRICE_CACHE_WRITE_PER_M=0.28"
if not defined PRTS_PRICE_CONSOLIDATION_INPUT_PER_M set "PRTS_PRICE_CONSOLIDATION_INPUT_PER_M=0"
if not defined PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M set "PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M=0"
if not defined PRTS_COST_CAP_USD set "PRTS_COST_CAP_USD=10"
if not defined PRTS_COST_SINCE set "PRTS_COST_SINCE=2026-11-24T00:00:00+08:00"

if not exist "%PRTS_DATA_ROOT%\secrets\deepseek.key" (
  echo [!] Missing %PRTS_DATA_ROOT%\secrets\deepseek.key
  echo     It will still start, but model calls will fail.
  echo.
)

cd /d "%~dp0"
npm run chat

echo.
echo [prts] exited.
pause
