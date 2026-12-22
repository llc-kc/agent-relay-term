$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'rebuild-unpacked.cjs') win32
if ($LASTEXITCODE -ne 0) { throw "Windows unpacked rebuild failed (exit $LASTEXITCODE)." }
