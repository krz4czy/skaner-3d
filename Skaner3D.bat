@echo off
setlocal EnableExtensions
chcp 65001 >nul
title Skaner 3D
set "ROOT=%LOCALAPPDATA%\Skaner3D"
set "HERE=%~dp0"
mkdir "%ROOT%" >nul 2>&1

echo Skaner 3D - instalator i starter
echo Folder: %ROOT%

if not exist "%SystemRoot%\System32\vcruntime140.dll" goto :needvc
if not exist "%SystemRoot%\System32\msvcp140.dll" goto :needvc
goto :aftervc
:needvc
echo Brak bibliotek Visual C++. Pobieram oficjalny instalator Microsoft...
powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://aka.ms/vs/17/release/vc_redist.x64.exe' -OutFile '%ROOT%\vc_redist.x64.exe'"
"%ROOT%\vc_redist.x64.exe" /install /quiet /norestart
:aftervc

set "PY=%ROOT%\python\python.exe"
if not exist "%PY%" (
  echo Pobieram przenosnego Pythona...
  powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://www.python.org/ftp/python/3.12.8/python-3.12.8-embed-amd64.zip' -OutFile '%ROOT%\python-embed.zip'"
  powershell -NoProfile -Command "Expand-Archive -Force '%ROOT%\python-embed.zip' '%ROOT%\python'"
  powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://bootstrap.pypa.io/get-pip.py' -OutFile '%ROOT%\get-pip.py'"
)

mkdir "%ROOT%\backend" >nul 2>&1
if exist "%HERE%backend\server.py" (
  copy /Y "%HERE%backend\*.py" "%ROOT%\backend\" >nul
  copy /Y "%HERE%backend\requirements.txt" "%ROOT%\backend\" >nul
) else if exist "%HERE%windows\payload\server.py" (
  copy /Y "%HERE%windows\payload\*.py" "%ROOT%\backend\" >nul
  copy /Y "%HERE%windows\payload\requirements.txt" "%ROOT%\backend\" >nul
) else (
  echo Brak plikow backendu obok launchera. Uzyj Skaner3D.exe z wydania.
  goto :fail
)

rem Embedded Python ignores the script folder unless backend is listed in ._pth.
> "%ROOT%\python\python312._pth" (
  echo python312.zip
  echo .
  echo Lib\site-packages
  echo %ROOT%\backend
  echo import site
)
if not exist "%ROOT%\python\Lib\site-packages\pip" (
  "%PY%" "%ROOT%\get-pip.py" --no-warn-script-location
  if errorlevel 1 goto :fail
)

if not exist "%ROOT%\python\packages.ok" (
  echo Instaluje biblioteki...
  "%PY%" -m pip install --disable-pip-version-check --only-binary=:all: -r "%ROOT%\backend\requirements.txt"
  if errorlevel 1 goto :fail
  echo ok> "%ROOT%\python\packages.ok"
)

set "COLMAP_ZIP=colmap-x64-windows-nocuda.zip"
nvidia-smi -L >nul 2>&1
if not errorlevel 1 (
  echo Wykryto NVIDIA - COLMAP z CUDA.
  set "COLMAP_ZIP=colmap-x64-windows-cuda.zip"
) else (
  echo Brak NVIDIA - COLMAP na CPU.
)

call :findfile "%ROOT%\colmap" colmap.exe COLMAP_EXE
if not defined COLMAP_EXE (
  echo Pobieram COLMAP...
  powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://github.com/colmap/colmap/releases/download/4.2.1/%COLMAP_ZIP%' -OutFile '%ROOT%\colmap.zip'"
  powershell -NoProfile -Command "Expand-Archive -Force '%ROOT%\colmap.zip' '%ROOT%\colmap'"
)

call :findfile "%ROOT%\openmvs" DensifyPointCloud.exe MVS_EXE
if not defined MVS_EXE (
  echo Pobieram OpenMVS...
  powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://github.com/cdcseacave/openMVS/releases/download/v2.4.0/OpenMVS_Windows_x64.zip' -OutFile '%ROOT%\openmvs.zip'"
  powershell -NoProfile -Command "Expand-Archive -Force '%ROOT%\openmvs.zip' '%ROOT%\openmvs'"
  call :findfile "%ROOT%\openmvs" DensifyPointCloud.exe MVS_EXE
)

for %%I in ("%MVS_EXE%") do set "MVS_DIR=%%~dpI"
if exist "%ROOT%\colmap\plugins" set "QT_PLUGIN_PATH=%ROOT%\colmap\plugins"

set "SKANER_DATA=%ROOT%\data"
set "SKANER_HOST=127.0.0.1"
set "SKANER_PORT=8787"
set "SKANER_TOOL_DIRS=%ROOT%\colmap;%ROOT%\colmap\bin;%ROOT%\openmvs;%MVS_DIR%"
set "PATH=%ROOT%\colmap\bin;%ROOT%\colmap;%MVS_DIR%;%PATH%"

powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8787/health).StatusCode } catch { exit 1 }" >nul 2>&1
if errorlevel 1 (
  start "Skaner3D backend" /MIN "%PY%" "%ROOT%\backend\server.py"
  timeout /t 3 /nobreak >nul
)

set "TS="
if exist "%ProgramFiles%\Tailscale\tailscale.exe" set "TS=%ProgramFiles%\Tailscale\tailscale.exe"
if not defined TS if exist "%ProgramFiles(x86)%\Tailscale\tailscale.exe" set "TS=%ProgramFiles(x86)%\Tailscale\tailscale.exe"
if not defined TS (
  where tailscale >nul 2>&1 && set "TS=tailscale"
)
if not defined TS (
  echo Nie znaleziono tailscale.exe. Zainstaluj Tailscale i zaloguj sie.
) else (
  echo Znaleziono Tailscale: %TS%
  "%TS%" serve --yes --bg 8787
  if errorlevel 1 "%TS%" serve --bg 8787
  if errorlevel 1 echo tailscale serve nie wystartowal. Sprawdz logowanie, HTTPS w https://login.tailscale.com/admin/dns i uruchom jako administrator.
)

if defined TS for /f "usebackq delims=" %%A in (`powershell -NoProfile -Command "$s = & '%TS%' status --json | ConvertFrom-Json; $s.Self.DNSName.TrimEnd('.')"`) do set "DNS=%%A"
if "%DNS%"=="" (
  echo Nie udalo sie odczytac nazwy Tailscale.
  set "LINK=https://krz4czy.github.io/skaner-3d/"
) else (
  set "LINK=https://krz4czy.github.io/skaner-3d/?backend=https://%DNS%"
)

echo.
echo Link dla telefonu:
echo %LINK%
echo %LINK%| clip
echo Link skopiowany do schowka. Wklej go na iPhonie.
"%PY%" -c "import segno,sys; segno.make(sys.argv[1], error='m').terminal(compact=True)" "%LINK%"
echo.
echo Zostaw to okno otwarte.
echo Autostart: skopiuj skrot tego pliku do folderu Autostart.
pause
endlocal
exit /b 0

:findfile
set "%~3="
for /f "delims=" %%F in ('dir /s /b "%~1\%~2" 2^>nul') do (
  set "%~3=%%F"
  goto :eof
)
goto :eof

:fail
echo Instalacja nie powiodla sie.
pause
exit /b 1
