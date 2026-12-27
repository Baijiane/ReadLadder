param(
    [switch]$NoBundle
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\toolchain.ps1')
$null = Initialize-ResearchReaderToolchain
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location $root

if ($NoBundle) {
    & npm run tauri build -- --no-bundle
} else {
    & npm run tauri build
}
exit $LASTEXITCODE
