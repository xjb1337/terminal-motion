param(
  [string]$OutDir = "dist\tauri"
)

$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..")
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $cargoBin) {
  $env:Path = "$cargoBin;$env:Path"
}

Push-Location (Join-Path $root "src-tauri")
try {
  cargo build --release
  if ($LASTEXITCODE -ne 0) {
    throw "cargo build --release failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

$exeSource = Join-Path $root "src-tauri\target\release\TerminalMotion.exe"
if (-not (Test-Path $exeSource)) {
  throw "Expected release binary not found: $exeSource"
}

$outFull = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $root $OutDir }
$bundleDir = Join-Path $outFull "Terminal Motion-win32-x64"
New-Item -ItemType Directory -Force $bundleDir | Out-Null
$exeDest = Join-Path $bundleDir "TerminalMotion.exe"
Copy-Item -LiteralPath $exeSource -Destination $exeDest -Force

$zipPath = Join-Path $outFull "TerminalMotion-Windows-x64.zip"
if (Test-Path $zipPath) {
  Remove-Item -LiteralPath $zipPath -Force
}
Compress-Archive -LiteralPath $bundleDir -DestinationPath $zipPath -CompressionLevel Optimal -Force

$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash.ToLowerInvariant()
$checksumPath = "$zipPath.sha256"
[System.IO.File]::WriteAllText($checksumPath, "$hash  $(Split-Path -Leaf $zipPath)`n", [System.Text.UTF8Encoding]::new($false))

Write-Output $exeDest
Write-Output $zipPath
Write-Output $checksumPath
