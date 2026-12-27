# Windows standalone CLI installer: run inside extracted release directory.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-AddToPath]
param(
  [switch]$AddToPath,
  [string]$InstallRoot,
  [string]$BinDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$src = $PSScriptRoot
if (-not $src) { $src = Split-Path -Parent $MyInvocation.MyCommand.Path }

$required = @('profer.exe', 'programmatic.js', 'programmatic-runtime.json', 'node_modules')
foreach ($item in $required) {
  if (-not (Test-Path -LiteralPath (Join-Path $src $item))) {
    throw "Missing '$item'. Run install.ps1 from a complete Profer CLI release directory."
  }
}

$baseLocal = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
$root = if ($InstallRoot) { [System.IO.Path]::GetFullPath($InstallRoot) } else { Join-Path $baseLocal 'Profer\cli' }
$bin = if ($BinDir) { [System.IO.Path]::GetFullPath($BinDir) } else { Join-Path $baseLocal 'Profer\bin' }
$cmdPath = Join-Path $bin 'profer.cmd'
$exeConflict = Join-Path $bin 'profer.exe'
$marker = 'REM profer-cli-managed'

New-Item -ItemType Directory -Force -Path $root, $bin | Out-Null

if (Test-Path -LiteralPath $exeConflict) {
  throw "Refusing to shadow existing executable: $exeConflict"
}
if (Test-Path -LiteralPath $cmdPath) {
  $existing = Get-Content -LiteralPath $cmdPath -Raw
  if (-not ($existing.Contains($marker) -and $existing.Contains($root))) {
    throw "Existing file is not managed by Profer CLI, refusing to overwrite: $cmdPath"
  }
}

$next = Join-Path $root ('runtime-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
$tmpCmd = Join-Path $bin ('.profer.' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.cmd')
$committed = $false

try {
  New-Item -ItemType Directory -Path $next | Out-Null
  foreach ($item in $required) {
    Copy-Item -LiteralPath (Join-Path $src $item) -Destination (Join-Path $next $item) -Recurse -Force
  }
  $nextExe = Join-Path $next 'profer.exe'
  $versionOut = & $nextExe --version 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "New version failed startup check; existing command was left unchanged. $versionOut"
  }
  $version = ($versionOut | Out-String).Trim()
  New-Item -ItemType File -Path (Join-Path $next '.profer-install') -Force | Out-Null

  $shim = "@echo off`r`n$marker`r`n`"$nextExe`" %*`r`n"
  [System.IO.File]::WriteAllText($tmpCmd, $shim, [System.Text.Encoding]::ASCII)
  Move-Item -LiteralPath $tmpCmd -Destination $cmdPath -Force
  $committed = $true

  Write-Output "Profer CLI $version installed: $cmdPath"
} finally {
  if (Test-Path -LiteralPath $tmpCmd) { Remove-Item -LiteralPath $tmpCmd -Force -ErrorAction SilentlyContinue }
  if (-not $committed -and (Test-Path -LiteralPath $next)) {
    Remove-Item -LiteralPath $next -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$segments = @()
if ($userPath) { $segments = $userPath -split ';' | Where-Object { $_ -ne '' } }
$alreadyInPath = $segments | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $bin.TrimEnd('\').ToLowerInvariant() }

if (-not $alreadyInPath) {
  if ($AddToPath) {
    $newPath = (@($segments) + $bin) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    Write-Output "Added $bin to your user PATH. Open a new terminal to use 'profer'."
  } else {
    Write-Output "Add this directory to your PATH and open a new terminal:"
    Write-Output "  $bin"
  }
}
