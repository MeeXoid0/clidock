@echo off
setlocal EnableDelayedExpansion

set "SCRIPT_DIR=%~dp0"
set "MAIN_TS=%SCRIPT_DIR%src\main.ts"

if not "%HTTP_PROXY%%HTTPS_PROXY%%ALL_PROXY%%http_proxy%%https_proxy%%all_proxy%"=="" (
  if "%NODE_USE_ENV_PROXY%"=="" set "NODE_USE_ENV_PROXY=1"
)

if defined CLIDOCK_NODE_BIN (
  if exist "%CLIDOCK_NODE_BIN%" (
    "%CLIDOCK_NODE_BIN%" "%MAIN_TS%" %*
    exit /b %ERRORLEVEL%
  )
)

where node >nul 2>nul
if %ERRORLEVEL%==0 (
  node -e "const [M,m]=process.versions.node.split('.').map(Number);process.exit(M>22||(M===22&&m>=18)?0:1)" >nul 2>nul
  if !ERRORLEVEL!==0 (
    node "%MAIN_TS%" %*
    exit /b !ERRORLEVEL!
  )
)

set "CLIDOCK_BASE=%CLIDOCK_HOME%"
if "%CLIDOCK_BASE%"=="" set "CLIDOCK_BASE=%USERPROFILE%\.clidock"
set "FALLBACK_NODE=%CLIDOCK_BASE%\runtime\node\node.exe"
if exist "%FALLBACK_NODE%" (
  "%FALLBACK_NODE%" "%MAIN_TS%" %*
  exit /b %ERRORLEVEL%
)

echo error: CliDock requires Node.js ^>= 22.18.0. Run '.\install.ps1' to bootstrap an isolated runtime automatically. 1>&2
exit /b 1
