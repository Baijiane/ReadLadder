param(
    [string]$Python = "",
    [string]$NewVersion = "biomed-open-v1.0.1",
    [switch]$KeepPack
)
$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$appRoot = (Resolve-Path (Join-Path $here "..\..")).Path
$workspace = Split-Path $appRoot -Parent
$packDir = Join-Path $appRoot "src-tauri\resources\knowledge\biomed-open-v1.0.0"
$outDir = Join-Path $workspace "docs\evidence\v0.3-first-delivery"
if (-not $Python) {
    $candidate = "C:\Users\xiaomu\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
    if (Test-Path $candidate) { $Python = $candidate } else { $Python = "python" }
}
if (-not (Test-Path (Join-Path $packDir "manifest.json"))) { throw "bundled pack missing at $packDir" }

$work = Join-Path $env:TEMP ("rr_p9_update_pack_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$serveDir = Join-Path $work "serve"
$logPath = Join-Path $outDir "update-rollback-evidence-log.txt"
$server = $null
$oldEap = $ErrorActionPreference
try {
    $buildOut = & $Python (Join-Path $here "make_update_pack.py") $packDir $serveDir $NewVersion 2>&1
    if ($LASTEXITCODE -ne 0) { throw "make_update_pack failed: $buildOut" }
    $buildText = ($buildOut | Out-String).Trim()
    Write-Output "update pack built: $buildText"

    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    $server = Start-Process -FilePath $Python -ArgumentList @("-m", "http.server", "$port", "--bind", "127.0.0.1", "--directory", $serveDir) -PassThru -WindowStyle Hidden
    $manifestUrl = "http://127.0.0.1:$port/manifest.json"
    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        try { $r = Invoke-WebRequest -Uri $manifestUrl -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { $ready = $true; break } } catch { }
    }
    if (-not $ready) { throw "local update test server did not become ready at $manifestUrl" }

    $toolchain = Join-Path $appRoot "scripts\lib\toolchain.ps1"
    $cargoCmd = ". '$toolchain'; Initialize-ResearchReaderToolchain | Out-Null; & cargo run --quiet --features evidence-bins --bin p9-update-evidence --manifest-path '$(Join-Path $appRoot 'src-tauri\Cargo.toml')' --offline -- --manifest-url '$manifestUrl' --new-version '$NewVersion' --out '$outDir'"
    # Windows PowerShell treats native stderr lines as ErrorRecords. Compiler
    # warnings are not a failed evidence run; rely on the child exit code.
    $savedEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $runOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -Command $cargoCmd 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $savedEap
    $runText = ($runOut | Out-String).Trim()
    Write-Output $runText
    $log = @(
        "v0.3 knowledge-pack update/rollback evidence runner",
        "generated_at_utc: $((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))",
        "bundled_pack: $packDir",
        "synthetic_next_version: $NewVersion",
        "manifest_url: $manifestUrl",
        "local_test_server_only: true",
        "make_update_pack: $buildText",
        "exit_code: $code",
        "--- p9 output ---",
        $runText
    ) -join "`n"
    Set-Content -Path $logPath -Value $log -Encoding UTF8
    if ($KeepPack -and (Test-Path $serveDir)) {
        $keepDir = Join-Path $outDir "update-rollback-test-pack"
        if (Test-Path $keepDir) { Remove-Item -Recurse -Force $keepDir }
        Copy-Item -Recurse -Force $serveDir $keepDir
    }
    if ($code -ne 0) { exit $code }
}
finally {
    if ($server -and -not $server.HasExited) { try { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue } catch { } }
    if (-not $KeepPack) { try { Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue } catch { } }
}
