#Requires -Version 5.1
<#
.SYNOPSIS
  CliDock Native Windows Installer (Zero Administrator privileges required).

.DESCRIPTION
  Installs CliDock globally into %USERPROFILE%\.clidock (or runs in local git-clone mode with -Local),
  bootstraps an isolated Node.js >= 22.18.0 runtime if needed, verifies SHA-256 checksums,
  creates clidock.cmd and clidock.ps1 shims on your user PATH, and optionally downloads
  verified upstream CLI binaries (claude.exe, codex.exe, agy.exe).

.EXAMPLE
  irm https://raw.githubusercontent.com/MeeXoid0/clidock/main/install.ps1 | iex

.EXAMPLE
  .\install.ps1 -Local -Providers none -NoModifyPath
#>
[CmdletBinding()]
param(
  [switch]$Local,
  [string]$Providers = "",
  [string]$Version = "",
  [string]$Repo = "",
  [string]$InstallDir = "",
  [string]$BinDir = "",
  [switch]$NoModifyPath,
  [switch]$SkipTests,
  [switch]$Yes
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$CLIDOCK_REPO = if ($Repo) { $Repo } elseif ($env:CLIDOCK_REPO) { $env:CLIDOCK_REPO } else { "MeeXoid0/clidock" }
$NODE_FALLBACK_VERSION = "22.21.1"
$MIN_NODE_MAJOR = 22
$MIN_NODE_MINOR = 18

function Write-Info([string]$Msg) { Write-Host "[clidock] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg) { Write-Host "[clidock] OK: $Msg" -ForegroundColor Green }
function Write-WarnMsg([string]$Msg) { Write-Host "[clidock] WARN: $Msg" -ForegroundColor Yellow }
function Fail-Install([string]$Msg) { throw "CliDock installer error: $Msg" }

function Test-NodeVersion([string]$NodeExe) {
  if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe)) { return $false }
  try {
    $raw = ((& $NodeExe -v 2>$null) -join "").Trim()
    if ($raw -match '^v(\d+)\.(\d+)\.(\d+)') {
      $maj = [int]$Matches[1]
      $min = [int]$Matches[2]
      return ($maj -gt $MIN_NODE_MAJOR) -or ($maj -eq $MIN_NODE_MAJOR -and $min -ge $MIN_NODE_MINOR)
    }
  } catch {
    return $false
  }
  return $false
}

function Get-WinArch {
  $arch = $env:PROCESSOR_ARCHITECTURE
  if ($arch -eq "ARM64") { return "arm64" }
  return "x64"
}

function Ensure-NodeRuntime([string]$RuntimeRoot) {
  if ($env:CLIDOCK_NODE_BIN -and (Test-NodeVersion $env:CLIDOCK_NODE_BIN)) {
    return (Resolve-Path -LiteralPath $env:CLIDOCK_NODE_BIN).Path
  }

  $sysNode = Get-Command node -ErrorAction SilentlyContinue
  if ($sysNode -and (Test-NodeVersion $sysNode.Source)) {
    Write-Ok "Using system Node.js $((& $sysNode.Source -v).Trim()) ($($sysNode.Source))"
    return $sysNode.Source
  }

  $localNode = Join-Path $RuntimeRoot "node\node.exe"
  if (Test-NodeVersion $localNode) {
    Write-Ok "Using isolated Node.js $((& $localNode -v).Trim()) ($localNode)"
    return $localNode
  }

  $arch = Get-WinArch
  $zipName = "node-v$NODE_FALLBACK_VERSION-win-$arch.zip"
  $baseUrl = "https://nodejs.org/dist/v$NODE_FALLBACK_VERSION"
  $tmpStage = Join-Path ([IO.Path]::GetTempPath()) ("clidock-node-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmpStage | Out-Null

  try {
    Write-Info "Bootstrapping isolated Node.js v$NODE_FALLBACK_VERSION ($arch) into $RuntimeRoot..."
    $zipPath = Join-Path $tmpStage $zipName
    $sumsPath = Join-Path $tmpStage "SHASUMS256.txt"
    Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$zipName" -OutFile $zipPath
    Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/SHASUMS256.txt" -OutFile $sumsPath

    $expectedLine = Get-Content -LiteralPath $sumsPath | Where-Object { $_ -match "\s+\*?$([Regex]::Escape($zipName))$" } | Select-Object -First 1
    if (-not $expectedLine) { Fail-Install "Could not find SHA-256 entry for $zipName in SHASUMS256.txt." }
    $expectedHash = ($expectedLine.Trim() -split '\s+')[0].ToLowerInvariant()
    $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
      Fail-Install "SHA-256 mismatch for $zipName (expected $expectedHash, got $actualHash)."
    }

    $extractDir = Join-Path $tmpStage "extract"
    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
    $innerDir = Join-Path $extractDir "node-v$NODE_FALLBACK_VERSION-win-$arch"
    $destNodeDir = Join-Path $RuntimeRoot "node"
    New-Item -ItemType Directory -Force -Path $RuntimeRoot | Out-Null
    if (Test-Path -LiteralPath $destNodeDir) { Remove-Item -Recurse -Force -LiteralPath $destNodeDir }
    Move-Item -LiteralPath $innerDir -Destination $destNodeDir
    Write-Ok "Installed & SHA-256 verified isolated Node.js v$NODE_FALLBACK_VERSION."
    return (Join-Path $destNodeDir "node.exe")
  } finally {
    if (Test-Path -LiteralPath $tmpStage) { Remove-Item -Recurse -Force -LiteralPath $tmpStage -ErrorAction SilentlyContinue }
  }
}

function Set-UserOnlyAcl([string]$DirPath) {
  try {
    if (-not (Test-Path -LiteralPath $DirPath)) { return }
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $DirPath /inheritance:r /grant:r "${me}:(OI)(CI)F" 2>$null | Out-Null
  } catch {
    # Best-effort ACL tightening
  }
}

function Ensure-IsolatedStateDirs([string]$StateRoot) {
  $subdirs = @(
    $StateRoot,
    (Join-Path $StateRoot "claude-home"),
    (Join-Path $StateRoot "codex-home"),
    (Join-Path $StateRoot "agy-home"),
    (Join-Path $StateRoot "workdir"),
    (Join-Path $StateRoot "codex-workdir"),
    (Join-Path $StateRoot "agy-workdir"),
    (Join-Path $StateRoot "tmp")
  )
  foreach ($d in $subdirs) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
  }
  Set-UserOnlyAcl $StateRoot
}

function Write-WindowsShims([string]$TargetBinDir, [string]$AppRoot, [string]$ClidockHome, [string]$NodeExe, [bool]$IsGlobal) {
  New-Item -ItemType Directory -Force -Path $TargetBinDir | Out-Null
  $cmdShim = Join-Path $TargetBinDir "clidock.cmd"
  $ps1Shim = Join-Path $TargetBinDir "clidock.ps1"

  $mainExpr = if ($IsGlobal) { "%CLIDOCK_HOME%\current\src\main.ts" } else { (Join-Path $AppRoot "src\main.ts") }
  $psMainExpr = if ($IsGlobal) { 'Join-Path $env:CLIDOCK_HOME "current\src\main.ts"' } else { "'$((Join-Path $AppRoot "src\main.ts").Replace("'", "''"))'" }

  $cmdBody = @"
@echo off
setlocal
if "%CLIDOCK_HOME%"=="" set "CLIDOCK_HOME=$ClidockHome"
set "CLIDOCK_CLI_NAME=clidock"
if not "%HTTP_PROXY%%HTTPS_PROXY%%ALL_PROXY%%http_proxy%%https_proxy%%all_proxy%"=="" (
  if "%NODE_USE_ENV_PROXY%"=="" set "NODE_USE_ENV_PROXY=1"
)
if exist "%CLIDOCK_HOME%\runtime\node\node.exe" (
  "%CLIDOCK_HOME%\runtime\node\node.exe" "$mainExpr" %*
  exit /b %ERRORLEVEL%
)
if exist "$NodeExe" (
  "$NodeExe" "$mainExpr" %*
  exit /b %ERRORLEVEL%
)
node "$mainExpr" %*
exit /b %ERRORLEVEL%
"@
  Set-Content -LiteralPath $cmdShim -Value $cmdBody -Encoding ASCII

  $ps1Body = @"
if (-not `$env:CLIDOCK_HOME) { `$env:CLIDOCK_HOME = '$($ClidockHome.Replace("'", "''"))' }
`$env:CLIDOCK_CLI_NAME = 'clidock'
if (`$env:HTTP_PROXY -or `$env:HTTPS_PROXY -or `$env:ALL_PROXY -or `$env:http_proxy -or `$env:https_proxy -or `$env:all_proxy) {
  if (-not `$env:NODE_USE_ENV_PROXY) { `$env:NODE_USE_ENV_PROXY = '1' }
}
`$runtimeNode = Join-Path `$env:CLIDOCK_HOME 'runtime\node\node.exe'
`$nodeBin = if (Test-Path -LiteralPath `$runtimeNode) { `$runtimeNode } elseif (Test-Path -LiteralPath '$($NodeExe.Replace("'", "''"))') { '$($NodeExe.Replace("'", "''"))' } else { 'node' }
`$mainTs = $psMainExpr
& `$nodeBin `$mainTs @args
exit `$LASTEXITCODE
"@
  Set-Content -LiteralPath $ps1Shim -Value $ps1Body -Encoding UTF8
  Write-Ok "Installed shims: $cmdShim and $ps1Shim"
}

function Add-ToUserPath([string]$DirToAdd) {
  if ($NoModifyPath) {
    Write-WarnMsg "Skipped modifying user PATH (-NoModifyPath). Add $DirToAdd manually."
    return
  }
  $cur = [Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @()
  if ($cur) { $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim() -ne "" } }
  $normTarget = $DirToAdd.TrimEnd('\').ToLowerInvariant()
  foreach ($p in $parts) {
    if ($p.TrimEnd('\').ToLowerInvariant() -eq $normTarget) {
      Write-Ok "$DirToAdd is already on your user PATH."
      return
    }
  }
  $next = if ($parts.Count -gt 0) { ($parts + $DirToAdd) -join ';' } else { $DirToAdd }
  [Environment]::SetEnvironmentVariable("Path", $next, "User")
  $env:Path = "$DirToAdd;$env:Path"
  Write-Ok "Added $DirToAdd to your user PATH (open a new terminal if needed)."
}

# Resolve install layout
$defaultHome = if ($env:CLIDOCK_HOME) { $env:CLIDOCK_HOME } else { Join-Path $env:USERPROFILE ".clidock" }
$installHome = if ($InstallDir) { [IO.Path]::GetFullPath($InstallDir) } else { [IO.Path]::GetFullPath($defaultHome) }
$targetBinDir = if ($BinDir) { [IO.Path]::GetFullPath($BinDir) } else { Join-Path $installHome "bin" }

$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$isLocalRepo = $Local.IsPresent -and (Test-Path -LiteralPath (Join-Path $scriptDir "src\main.ts"))
if ($Local.IsPresent -and -not $isLocalRepo) {
  Fail-Install "-Local specified, but src\main.ts was not found in $scriptDir."
}

Write-Info "Step 1/5 · Checking Node.js >= 22.18.0 runtime"
$nodeExe = Ensure-NodeRuntime (Join-Path $installHome "runtime")

if ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:ALL_PROXY -or $env:http_proxy -or $env:https_proxy -or $env:all_proxy) {
  if (-not $env:NODE_USE_ENV_PROXY) { $env:NODE_USE_ENV_PROXY = "1" }
}

$appRoot = ""
$stateRoot = ""

if ($isLocalRepo) {
  Write-Info "Step 2/5 · Configuring local repository install ($scriptDir)"
  $appRoot = $scriptDir
  $stateRoot = Join-Path $installHome "state"
  Ensure-IsolatedStateDirs $stateRoot
  Write-WindowsShims -TargetBinDir $targetBinDir -AppRoot $appRoot -ClidockHome $installHome -NodeExe $nodeExe -IsGlobal $false
} else {
  Write-Info "Step 2/5 · Fetching verified CliDock release from GitHub ($CLIDOCK_REPO)"
  $headers = @{ "User-Agent" = "clidock-win-installer/0.2.0"; "Accept" = "application/vnd.github+json" }
  if ($env:GITHUB_TOKEN) { $headers["Authorization"] = "Bearer $($env:GITHUB_TOKEN)" }

  $apiUrl = if ($Version) {
    $tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
    "https://api.github.com/repos/$CLIDOCK_REPO/releases/tags/$tag"
  } else {
    "https://api.github.com/repos/$CLIDOCK_REPO/releases/latest"
  }

  $release = $null
  try {
    $release = Invoke-RestMethod -UseBasicParsing -Uri $apiUrl -Headers $headers
  } catch {
    if (-not $Version) {
      $all = Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$CLIDOCK_REPO/releases?per_page=1" -Headers $headers
      if ($all -and $all.Count -gt 0) { $release = $all[0] }
    }
    if (-not $release) { throw }
  }

  $releaseTag = [string]$release.tag_name
  $tarballName = "clidock-$releaseTag.tar.gz"
  $tarAsset = $release.assets | Where-Object { $_.name -eq $tarballName } | Select-Object -First 1
  $sumsAsset = $release.assets | Where-Object { $_.name -eq "SHA256SUMS" } | Select-Object -First 1
  if (-not $tarAsset -or -not $sumsAsset) {
    Fail-Install "Release $releaseTag is missing $tarballName or SHA256SUMS."
  }

  $tmpStage = Join-Path ([IO.Path]::GetTempPath()) ("clidock-dl-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmpStage | Out-Null
  try {
    $tarPath = Join-Path $tmpStage $tarballName
    $sumsPath = Join-Path $tmpStage "SHA256SUMS"
    Invoke-WebRequest -UseBasicParsing -Uri $tarAsset.browser_download_url -OutFile $tarPath
    Invoke-WebRequest -UseBasicParsing -Uri $sumsAsset.browser_download_url -OutFile $sumsPath

    $sumLine = Get-Content -LiteralPath $sumsPath | Where-Object { $_ -match "\s+\*?$([Regex]::Escape($tarballName))$" } | Select-Object -First 1
    if (-not $sumLine) { Fail-Install "SHA256SUMS missing entry for $tarballName." }
    $expectedSha = ($sumLine.Trim() -split '\s+')[0].ToLowerInvariant()
    $actualSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $tarPath).Hash.ToLowerInvariant()
    if ($actualSha -ne $expectedSha) {
      Fail-Install "SHA-256 verification failed for $tarballName (expected $expectedSha, got $actualSha)."
    }
    Write-Ok "Downloaded & SHA-256 verified $tarballName ($($actualSha.Substring(0, 16))...)"

    $releasesDir = Join-Path $installHome "releases"
    $targetRelDir = Join-Path $releasesDir $releaseTag
    $tmpRelDir = "$targetRelDir.tmp.$PID"
    New-Item -ItemType Directory -Force -Path $tmpRelDir | Out-Null

    & tar.exe -xzf $tarPath --strip-components=1 -C $tmpRelDir
    if ($LASTEXITCODE -ne 0) { Fail-Install "tar.exe failed extracting $tarballName." }

    if (Test-Path -LiteralPath $targetRelDir) { Remove-Item -Recurse -Force -LiteralPath $targetRelDir }
    Move-Item -LiteralPath $tmpRelDir -Destination $targetRelDir

    $currentLink = Join-Path $installHome "current"
    if (Test-Path -LiteralPath $currentLink) {
      cmd.exe /c rmdir "$currentLink" 2>$null | Out-Null
      if (Test-Path -LiteralPath $currentLink) { Remove-Item -Recurse -Force -LiteralPath $currentLink }
    }
    New-Item -ItemType Junction -Path $currentLink -Target $targetRelDir | Out-Null

    $appRoot = $currentLink
    $stateRoot = Join-Path $installHome "state"
    Ensure-IsolatedStateDirs $stateRoot
    Write-WindowsShims -TargetBinDir $targetBinDir -AppRoot $appRoot -ClidockHome $installHome -NodeExe $nodeExe -IsGlobal $true
  } finally {
    if (Test-Path -LiteralPath $tmpStage) { Remove-Item -Recurse -Force -LiteralPath $tmpStage -ErrorAction SilentlyContinue }
  }
}

Write-Info "Step 3/5 · Selecting upstream CLI binaries"
$selectedProviders = if ($Providers) { $Providers.Trim().ToLowerInvariant() } elseif ($Yes) { "all" } else { "all" }
if ($selectedProviders -eq "none" -or $selectedProviders -eq "skip") {
  Write-Ok "Skipped upstream binary download (run 'clidock install' anytime)."
} else {
  $env:CLIDOCK_HOME = $installHome
  $env:CLIDOCK_BIN_DIR = $targetBinDir
  $env:CLIDOCK_STATE_DIR = $stateRoot
  & $nodeExe (Join-Path $appRoot "scripts\fetch-binaries.ts") --provider $selectedProviders
  if ($LASTEXITCODE -ne 0) {
    Write-WarnMsg "Some upstream binaries could not be downloaded automatically. Run 'clidock install' later to retry."
  } else {
    $expectedBins = if ($selectedProviders -eq "all") { @("claude", "codex", "agy") } else { $selectedProviders -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ } }
    $missingBins = @()
    foreach ($b in $expectedBins) {
      if (-not (Test-Path -LiteralPath (Join-Path $targetBinDir "$b.exe"))) {
        $missingBins += $b
      }
    }
    if ($missingBins.Count -gt 0) {
      Write-WarnMsg "Some selected provider binaries were not found in $targetBinDir ($($missingBins -join ', ')). Run 'clidock install' to retry."
    } else {
      Write-Ok "Upstream CLI binaries installed & verified in $targetBinDir"
    }
  }
}

Write-Info "Step 4/5 · Verifying installed CliDock command"
$cmdShimPath = Join-Path $targetBinDir "clidock.cmd"
$verOut = ((& $cmdShimPath --version) -join "`n").Trim()
if (-not $verOut) { Fail-Install "Failed executing $cmdShimPath --version." }
Write-Ok "Verified $verOut ($cmdShimPath)"

if (-not $SkipTests) {
  $unitDir = Join-Path $appRoot "test\unit"
  if (Test-Path -LiteralPath $unitDir) {
    $unitFiles = Get-ChildItem -LiteralPath $unitDir -Filter "*.test.ts" | ForEach-Object { $_.FullName }
    if ($unitFiles.Count -gt 0) {
      & $nodeExe --test --test-concurrency=6 @unitFiles
      if ($LASTEXITCODE -ne 0) { Fail-Install "Unit test verification failed." }
      Write-Ok "Offline unit & quarantine suite passed."
    }
  }
}

Write-Info "Step 5/5 · Finalizing user PATH"
Add-ToUserPath $targetBinDir

Write-Host ""
Write-Host "CliDock installed cleanly on Windows!" -ForegroundColor Green
Write-Host "  Home:     $installHome"
Write-Host "  Commands: clidock all · clidock doctor · clidock daemon install · clidock usage"
Write-Host "  Auth:     clidock login claude · clidock login codex · clidock login agy"
