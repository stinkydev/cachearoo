# Puts node.exe of the given version next to this script, for the installer.
# Checks it against the SHA-256 list nodejs.org publishes for the release.
param([Parameter(Mandatory = $true)][string]$Version)

$ErrorActionPreference = 'Stop'
$target = Join-Path $PSScriptRoot 'node.exe'

if (Test-Path $target) {
  $have = (& $target --version).Trim()
  if ($have -eq "v$Version") {
    Write-Host "node.exe $have already present"
    exit 0
  }
  Write-Host "Replacing node.exe $have with v$Version"
}

$base = "https://nodejs.org/dist/v$Version"
$tmp = "$target.download"
Write-Host "Downloading $base/win-x64/node.exe"
Invoke-WebRequest -Uri "$base/win-x64/node.exe" -OutFile $tmp -UseBasicParsing
$sums = (Invoke-WebRequest -Uri "$base/SHASUMS256.txt" -UseBasicParsing).Content

$line = ($sums -split "`n") | Where-Object { $_ -match '\s+win-x64/node\.exe\s*$' } | Select-Object -First 1
if (-not $line) { throw "No checksum for win-x64/node.exe in SHASUMS256.txt" }
$expected = ($line -split '\s+')[0].ToLower()
# Hash with .NET, not Get-FileHash: on GitHub's Windows runners, Windows
# PowerShell started from a pwsh step inherits pwsh's module path and can't
# load the module Get-FileHash comes from.
$stream = [System.IO.File]::OpenRead($tmp)
try {
  $bytes = [System.Security.Cryptography.SHA256]::Create().ComputeHash($stream)
} finally {
  $stream.Dispose()
}
$actual = -join ($bytes | ForEach-Object { $_.ToString('x2') })
if ($actual -ne $expected) {
  Remove-Item $tmp
  throw "Checksum mismatch for node.exe: expected $expected, got $actual"
}
Move-Item -Force $tmp $target
Write-Host "node.exe v$Version ready"
