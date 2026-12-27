$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\toolchain.ps1')

$info = Initialize-ResearchReaderToolchain
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))

# Dev-only data directory: separate from the Phase 0 spike (.data/spike.sqlite3).
if (-not $env:RESEARCH_READER_DATA_DIR) {
    $env:RESEARCH_READER_DATA_DIR = Join-Path $root '.data'
}

Write-Host "Research Reader dev: standard toolchain OK; data=$($env:RESEARCH_READER_DATA_DIR)"
Set-Location $root
& npm run tauri dev
exit $LASTEXITCODE
