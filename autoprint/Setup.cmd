@echo off
rem Double-click to set up AutoPrint (no questions): browser link, start at login, start now.
rem Printers are picked on NetSuite Helper's Settings page. "Setup.cmd -Ask" asks here instead.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Setup.ps1" %*
echo.
pause
