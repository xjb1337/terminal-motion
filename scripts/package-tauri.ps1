param(
  [string]$OutDir = "dist\tauri"
)

$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..")
$cargoBin = if ($env:CARGO_HOME) { Join-Path $env:CARGO_HOME "bin" } else { Join-Path $env:USERPROFILE ".cargo\bin" }
if (Test-Path -LiteralPath $cargoBin) {
  $env:Path = "$cargoBin;$env:Path"
}

# -Encoding UTF8: Windows PowerShell 5.1 would otherwise decode BOM-less UTF-8 files as ANSI.
$pkgJson = Get-Content -LiteralPath (Join-Path $root "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$tauriConf = Get-Content -LiteralPath (Join-Path $root "src-tauri\tauri.conf.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$cargoToml = Get-Content -LiteralPath (Join-Path $root "src-tauri\Cargo.toml") -Raw -Encoding UTF8
if ($cargoToml -notmatch '(?m)^version\s*=\s*"([^"]+)"') {
  throw "Could not read version from src-tauri/Cargo.toml"
}
$cargoVersion = $Matches[1]
$pkgVersion = [string]$pkgJson.version
$tauriVersion = [string]$tauriConf.version
if ($cargoVersion -ne $pkgVersion -or $cargoVersion -ne $tauriVersion) {
  throw "Version mismatch: Cargo.toml=$cargoVersion, package.json=$pkgVersion, tauri.conf.json=$tauriVersion"
}
$version = $cargoVersion

Push-Location (Join-Path $root "src-tauri")
try {
  cargo build --release
  if ($LASTEXITCODE -ne 0) {
    throw "cargo build --release failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

$targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root "src-tauri\target" }
$exeSource = Join-Path $targetDir "release\TerminalMotion.exe"
if (-not (Test-Path -LiteralPath $exeSource)) {
  throw "Expected release binary not found: $exeSource"
}

$outFull = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $root $OutDir }
$bundleDir = Join-Path $outFull "Terminal Motion-win32-x64"
# Start from an empty bundle dir so leftovers of earlier builds never ship in the zip.
if (Test-Path -LiteralPath $bundleDir) {
  Remove-Item -LiteralPath $bundleDir -Recurse -Force
}
New-Item -ItemType Directory -Force $bundleDir | Out-Null
$exeDest = Join-Path $bundleDir "TerminalMotion.exe"
Copy-Item -LiteralPath $exeSource -Destination $exeDest -Force

$zipPath = Join-Path $outFull "TerminalMotion-v$version-Windows-x64.zip"
if (Test-Path -LiteralPath $zipPath) {
  Remove-Item -LiteralPath $zipPath -Force
}
Compress-Archive -LiteralPath $bundleDir -DestinationPath $zipPath -CompressionLevel Optimal -Force

$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash.ToLowerInvariant()
$checksumPath = "$zipPath.sha256"
[System.IO.File]::WriteAllText($checksumPath, "$hash  $(Split-Path -Leaf $zipPath)`n", [System.Text.UTF8Encoding]::new($false))

Write-Output "Version: v$version"
Write-Output $exeDest
Write-Output $zipPath
Write-Output $checksumPath
