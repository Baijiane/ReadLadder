$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$appRoot = (Resolve-Path (Join-Path $here '..\..')).Path
$logPath = Join-Path $appRoot '..\docs\evidence\v0.3-first-delivery\cargo-test.log'
Set-Location $appRoot
. (Join-Path $appRoot 'scripts\lib\toolchain.ps1')
Initialize-ResearchReaderToolchain | Out-Null
# Windows PowerShell 5.1 converts native stderr (compiler warnings) into
# ErrorRecords; do not let that terminate the runner before reading exit code.
$ErrorActionPreference = 'Continue'
& cargo test --offline --manifest-path (Join-Path $appRoot 'src-tauri\Cargo.toml') 2>&1 | Out-File -Encoding utf8 $logPath
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
Write-Output ("CARGO_TEST_EXIT=$code")
exit $code
