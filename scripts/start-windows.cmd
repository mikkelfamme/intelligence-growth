@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0.." || exit /b 1
set "result=1"
set "LAUNCH_ARG=--demo"
set "ERROR_PREFIX="
if /I "%~1"=="--desktop" (
  set "LAUNCH_ARG=--desktop"
  set "ERROR_PREFIX=GROWTH_DESKTOP_ERROR "
)
if /I "%~1"=="--workspace" (
  set "LAUNCH_ARG=--workspace"
  set "NODE_OPTIONS="
  set "NODE_PATH="
)

if not exist "scripts\open-demo-windows.mjs" (
  echo %ERROR_PREFIX%Programfilerne mangler. Pak hele pakken ud, eller installer programmet igen.
  goto :finish
)

if /I not "%PROCESSOR_ARCHITECTURE%"=="AMD64" if /I not "%PROCESSOR_ARCHITEW6432%"=="AMD64" (
  echo %ERROR_PREFIX%Programmet kraever 64-bit Windows med Intel- eller AMD-processor.
  goto :finish
)

set "NODE_FOLDER=node-v24.22.3-win-x64"
set "TOOLS_DIR=%CD%\work\windows-demo\tools"
if not "%LAUNCH_ARG%"=="--demo" set "TOOLS_DIR=%CD%\work\desktop-runtime\tools"
set "TOOLS_DIR=%TOOLS_DIR%\%NODE_FOLDER%"
set "PROJECT_NODE=%TOOLS_DIR%\node.exe"
if "%LAUNCH_ARG%"=="--workspace" (
  if not defined LOCALAPPDATA (
    echo Windows-brugerens lokale mappe blev ikke fundet.
    goto :finish
  )
  set "TOOLS_DIR=%LOCALAPPDATA%\IntelligenceGrowth\Runtime\tools\%NODE_FOLDER%"
)
set "NODE_EXE=%TOOLS_DIR%\node.exe"
set "NODE_CHECK=%NODE_EXE%"
call :verify_node
if not errorlevel 1 goto :launch
if "%LAUNCH_ARG%"=="--workspace" (
  set "NODE_CHECK=%PROJECT_NODE%"
  call :verify_node
  if not errorlevel 1 (
    set "NODE_EXE=%PROJECT_NODE%"
    goto :launch
  )
)
call :install_node
if errorlevel 1 goto :finish

:launch
set "NODE_USE_SYSTEM_CA=1"
"%NODE_EXE%" "%CD%\scripts\open-demo-windows.mjs" %LAUNCH_ARG%
set "result=%errorlevel%"

:finish
popd
if not "%LAUNCH_ARG%"=="--desktop" if not "%result%"=="0" pause
exit /b %result%

:verify_node
if not exist "%NODE_CHECK%" exit /b 1
setlocal DisableDelayedExpansion
set "GROWTH_DESKTOP_TOKEN="
certutil.exe -hashfile "%NODE_CHECK%" SHA256 2>nul | findstr.exe /i /x /c:"86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6" >nul
exit /b %errorlevel%

:install_node
setlocal DisableDelayedExpansion
set "GROWTH_DESKTOP_TOKEN="
set "GROWTH_DESKTOP_IMPORT_ROOT="
set "GROWTH_DESKTOP_PROFILE="
set "GROWTH_DESKTOP_DIRECTORY="
where curl.exe >nul 2>&1 || goto :missing_tools
where certutil.exe >nul 2>&1 || goto :missing_tools
if not exist "%TOOLS_DIR%\" (
  mkdir "%TOOLS_DIR%" || goto :directory_failed
)
set "STAGE=%TOOLS_DIR%\download-%RANDOM%-%RANDOM%"
mkdir "%STAGE%" || goto :directory_failed
echo Henter den officielle Node.js 24.22.3 til den lokale vaerktoejsmappe ...
curl.exe --fail --location --proto "=https" --tlsv1.2 --retry 2 --connect-timeout 20 --output "%STAGE%\node.partial" "https://nodejs.org/dist/v24.22.3/win-x64/node.exe"
if errorlevel 1 goto :download_failed
set "NODE_CHECK=%STAGE%\node.partial"
call :verify_node
if errorlevel 1 goto :checksum_failed
if exist "%NODE_EXE%\" goto :placement_failed
move /y "%STAGE%\node.partial" "%NODE_EXE%" >nul
if errorlevel 1 (
  rem A second launcher may already have installed the same verified file.
  set "NODE_CHECK=%NODE_EXE%"
  call :verify_node
  if errorlevel 1 goto :placement_failed
)
rmdir /s /q "%STAGE%"
exit /b 0

:missing_tools
echo %ERROR_PREFIX%Windows mangler curl.exe eller certutil.exe til hentning og kontrol af Node.js.
exit /b 1

:directory_failed
echo %ERROR_PREFIX%Windows kunne ikke oprette den lokale vaerktoejsmappe "%TOOLS_DIR%".
exit /b 1

:checksum_failed
echo %ERROR_PREFIX%Hentningen gennemfoertes, men checksumkontrollen af Node.js mislykkedes.
goto :cleanup

:placement_failed
echo %ERROR_PREFIX%Node.js blev hentet og verificeret. Windows afviste placeringen "%NODE_EXE%".
goto :cleanup

:download_failed
echo %ERROR_PREFIX%Hentningen af Node.js mislykkedes. Se curl-fejlen ovenfor.

:cleanup
if exist "%STAGE%" rmdir /s /q "%STAGE%"
exit /b 1
