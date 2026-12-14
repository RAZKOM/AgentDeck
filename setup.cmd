@echo off
rem Agent Deck installer for Windows. Double-click it, or run from a terminal with options (setup.cmd --help).
rem Uses the Node.js runtime that ships inside Stream Deck, so nothing else needs to be installed.
setlocal
set "FIRST=%~1"
set "SCRIPT=%~dp0scripts\setup.mjs"
if /i "%~1"=="uninstall" (
  set "SCRIPT=%~dp0scripts\uninstall.mjs"
  shift
)
set "NODE="
for %%D in ("%ProgramFiles%\Elgato\StreamDeck\node" "%ProgramW6432%\Elgato\StreamDeck\node" "%ProgramFiles(x86)%\Elgato\StreamDeck\node") do (
  if not defined NODE for %%F in ("%%~D\node*.exe") do set "NODE=%%~F"
)
if not defined NODE for %%F in (node.exe) do set "NODE=%%~$PATH:F"
if not defined NODE (
  echo Could not find Stream Deck or Node.js.
  echo Install Stream Deck from https://www.elgato.com/downloads and run this again.
  if not defined FIRST pause
  exit /b 1
)
"%NODE%" "%SCRIPT%" %1 %2 %3 %4 %5 %6 %7 %8 %9
set "CODE=%ERRORLEVEL%"
rem Started by double-click (no arguments, launched through "cmd /c")? Keep the window open so the result can be read.
if not defined FIRST echo %CMDCMDLINE% | find /i " /c " >nul && pause
exit /b %CODE%
