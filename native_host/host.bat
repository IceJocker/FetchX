@echo off
setlocal
rem Locate FetchX.exe in both directory layouts:
rem   repo:    <repo>\native_host\host.bat          -> <repo>\dist\FetchX-win32-x64\FetchX.exe
rem   package: <app>\resources\app\native_host\host.bat -> <app>\FetchX.exe
set "FETCHX_EXE="
for %%I in ("%~dp0..\dist\FetchX-win32-x64\FetchX.exe") do if not defined FETCHX_EXE if exist "%%~fI" set "FETCHX_EXE=%%~fI"
for %%I in ("%~dp0..\..\..\FetchX.exe") do if not defined FETCHX_EXE if exist "%%~fI" set "FETCHX_EXE=%%~fI"
for %%I in ("%~dp0..\..\FetchX.exe") do if not defined FETCHX_EXE if exist "%%~fI" set "FETCHX_EXE=%%~fI"
if defined FETCHX_EXE (
  set "ELECTRON_RUN_AS_NODE=1"
  "%FETCHX_EXE%" "%~dp0host.cjs" %*
) else (
  node "%~dp0host.cjs" %*
)
