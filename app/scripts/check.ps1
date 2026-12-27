param(
    [switch]$SkipFrontend
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\toolchain.ps1')

$null = Initialize-ResearchReaderToolchain
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location $root

if (-not $SkipFrontend) {
    Write-Host "== npm run typecheck =="
    & npm run typecheck
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "== cargo fmt --check (optional; requires rustfmt component) =="
& cmd.exe /d /s /c "cargo fmt --version >nul 2>nul"
if ($LASTEXITCODE -eq 0) {
    & cargo fmt --manifest-path src-tauri\Cargo.toml -- --check
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "rustfmt is not installed for this toolchain; skipping optional fmt check."
}

Write-Host "== cargo test --all-targets =="
& cargo test --manifest-path src-tauri\Cargo.toml --all-targets
exit $LASTEXITCODE
