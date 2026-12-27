#requires -Version 5.1
<#
.SYNOPSIS
    Launch the built ReadLadder v0.8 executable with a fresh isolated data
    directory and fresh WebView2 profile, then run the v0.8 runtime probe.

.DESCRIPTION
    This is a local validation helper for the v0.8 final delivery. It is NOT
    part of the GitHub release workflow.

    What it does:
      1. Records the executable that is actually launched (path, size, SHA-256,
         PE version resources) and the fixture PDF used for import.
      2. Creates brand-new directories for RESEARCH_READER_DATA_DIR and
         WEBVIEW2_USER_DATA_FOLDER so the probe starts from a clean library.
      3. Starts the executable with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS set to
         --remote-debugging-port=<Port> (default 9342; the UI agent's dev
         helper uses 9339 and must not be touched).
      4. Waits for the WebView2 CDP page target, then runs
         v08-runtime-probe.mjs: reload and fresh-profile onboarding gate
         (default model deepseek-flash), localStorage onboarding bypass +
         reload, empty library with two-item main nav (library/learn) plus
         the bottom-left settings gear, four Settings tabs
         (ai/reading/data/about), the 阅读 coach-mode controls
         (step <-> all; localStorage rr.v08.coachMode), the 积累
         words/sentences empty states, file-input import via CDP, reader text
         layer, real mouse drag -> floating #selection-toolbar + 精读助手
         panel, underline/highlight toggles + note popover, annotations tab
         listing, Escape to close, reload persistence, all-mode auto
         sentence request, translation reminder -> page picker (默认不选,
         全选/清空/只译正文, 费用预估) -> cancel, no bilingual UI, narrow
         viewport overflow checks and computed-style v0.8 cobalt-theme checks
         (blue tokens, active nav / #ai-save primary button = #2448ff and
         >= 4.5 text contrast).
    v0.8 additions covered by the probe: the text-only ReadLadder + 阅读阶梯
    sidebar brand (no logo img), icon-only 新建文件夹 button, the 继续阅读 hero (title + button
    only; data-hero-source=recent|newest via localStorage rr.v08.homeHero),
    阅读 tab 首页展示 controls, 原句意思 sentence translation block, the
    确定要全文翻译吗？ reminder heading and 版式识别 estimate text in the page
    picker.

      5. Stops the app and writes runtime-launch.json + runtime-probe.log into
         the output directory.

    The probe does not call any model provider. The data directory is left in
    place (temporary location) for inspection; pass -RemoveDirectories to
    delete it after the run.

.PARAMETER ExePath
    Path to the executable to launch. Defaults to the release binary from
    D:\ResearchReaderData\cargo-target\release\ (the CARGO_TARGET_DIR used by
    app/scripts/package.ps1) or app/src-tauri/target/release/.

.PARAMETER Port
    CDP port. Default 9342 (dev helper uses 9339; v0.4 used 9340; v0.5/v0.6
    probes used the same default port 9342 and the v0.8 probe keeps it).
#>
[CmdletBinding()]
param(
    [string]$ExePath = '',
    [int]$Port = 9342,
    [string]$RepoRoot = '',
    [string]$FixturePath = '',
    [string]$DataDirectory = '',
    [string]$WebViewDirectory = '',
    [string]$OutputDirectory = '',
    [int]$StartupTimeoutSeconds = 45,
    [switch]$RemoveDirectories
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'release-common.ps1')

function Get-FullPathOrFail {
    param([string]$Path, [string]$Label)
    try {
        return [System.IO.Path]::GetFullPath($Path)
    } catch {
        Fail "$Label path is not valid: $Path ($($_.Exception.Message))"
    }
}

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
}
$RepoRoot = Get-FullPathOrFail -Path $RepoRoot -Label 'RepoRoot'
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'app\package.json') -PathType Leaf)) {
    Fail "RepoRoot does not look like the workspace root (missing app\package.json): $RepoRoot"
}

if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $OutputDirectory = Join-Path $RepoRoot 'docs\evidence\v0.8-ui\package\runtime'
}
$OutputDirectory = Get-FullPathOrFail -Path $OutputDirectory -Label 'OutputDirectory'
if (-not (Test-Path -LiteralPath $OutputDirectory -PathType Container)) {
    $null = New-Item -ItemType Directory -Path $OutputDirectory -Force
}

if ([string]::IsNullOrWhiteSpace($FixturePath)) {
    $FixturePath = Join-Path $RepoRoot 'app\fixtures\single-column.pdf'
}
$FixturePath = Get-FullPathOrFail -Path $FixturePath -Label 'FixturePath'
if (-not (Test-Path -LiteralPath $FixturePath -PathType Leaf)) { Fail "Fixture PDF not found: $FixturePath" }
$fixtureItem = Get-Item -LiteralPath $FixturePath
$fixtureSha = Get-FileSha256 -Path $FixturePath

# Fresh isolated state for this run.
$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
if ([string]::IsNullOrWhiteSpace($DataDirectory)) {
    $DataDirectory = Join-Path $env:TEMP ("researchreader-v08-probe-$stamp\data")
}
if ([string]::IsNullOrWhiteSpace($WebViewDirectory)) {
    $WebViewDirectory = Join-Path $env:TEMP ("researchreader-v08-probe-$stamp\webview2")
}
$DataDirectory = Get-FullPathOrFail -Path $DataDirectory -Label 'DataDirectory'
$WebViewDirectory = Get-FullPathOrFail -Path $WebViewDirectory -Label 'WebViewDirectory'
foreach ($pair in @(@('DataDirectory', $DataDirectory), @('WebViewDirectory', $WebViewDirectory))) {
    if (Test-Path -LiteralPath $pair[1]) {
        Fail "$($pair[0]) must be a brand-new path (already exists: $($pair[1])). Choose another -$($pair[0])."
    }
}

# Resolve the executable.
if ([string]::IsNullOrWhiteSpace($ExePath)) {
    $volumeRoot = [System.IO.Path]::GetPathRoot($RepoRoot)
    $candidates = @(
        (Join-Path (Join-Path $volumeRoot 'ResearchReaderData\cargo-target\release') 'ReadLadder.exe'),
        (Join-Path (Join-Path $volumeRoot 'ResearchReaderData\cargo-target\release') 'research-reader.exe'),
        (Join-Path $RepoRoot 'app\src-tauri\target\release\ReadLadder.exe'),
        (Join-Path $RepoRoot 'app\src-tauri\target\release\research-reader.exe'),
        (Join-Path $RepoRoot 'app\src-tauri\target\release\ResearchReader.exe')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $ExePath = $candidate; break }
    }
    if ([string]::IsNullOrWhiteSpace($ExePath)) {
        Fail "Could not find a release executable in: $($candidates -join '; '). Pass -ExePath explicitly."
    }
}
$ExePath = Get-FullPathOrFail -Path $ExePath -Label 'ExePath'
if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { Fail "Executable not found: $ExePath" }

$exeItem = Get-Item -LiteralPath $ExePath
$exeSha = Get-FileSha256 -Path $ExePath
$exeVersion = $exeItem.VersionInfo

# Remove stale probe outputs from a previous attempt (only known files).
foreach ($name in @('runtime-probe.json', 'runtime-probe.log', 'runtime-launch.json')) {
    $stale = Join-Path $OutputDirectory $name
    if (Test-Path -LiteralPath $stale -PathType Leaf) { Remove-Item -LiteralPath $stale -Force }
}
Get-ChildItem -LiteralPath $OutputDirectory -Filter '*.png' -File -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Force
}

# Refuse to guess when the port is already in use.
function Test-TcpPortOpen {
    param([int]$TcpPort)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect('127.0.0.1', $TcpPort, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne(300)) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}
if (Test-TcpPortOpen -TcpPort $Port) {
    Fail "Port $Port is already accepting connections; pass a different -Port (or stop the process using it)."
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCmd) { Fail 'node was not found on PATH; the runtime probe needs Node.js (v24).' }
$nodePath = $nodeCmd.Source
$probeScript = Join-Path $PSScriptRoot 'v08-runtime-probe.mjs'
if (-not (Test-Path -LiteralPath $probeScript -PathType Leaf)) { Fail "Probe script not found: $probeScript" }

# Fresh directories.
$null = New-Item -ItemType Directory -Path $DataDirectory -Force
$null = New-Item -ItemType Directory -Path $WebViewDirectory -Force

$debugArgs = "--remote-debugging-port=$Port"
$prevData = $env:RESEARCH_READER_DATA_DIR
$prevWebView = $env:WEBVIEW2_USER_DATA_FOLDER
$prevArgs = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS

$proc = $null
$probeExit = -1
$cdpReady = $false
$cdpTargetsJson = ''
$appStartError = $null
$mainWindowTitle = ''
$mainWindowTitleExpected = 'ReadLadder'
$mainWindowTitleOk = $false

try {
    $env:RESEARCH_READER_DATA_DIR = $DataDirectory
    $env:WEBVIEW2_USER_DATA_FOLDER = $WebViewDirectory
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $debugArgs

    Write-Section 'Launching ReadLadder for the v0.8 runtime probe'
    Write-Info "exe:            $ExePath"
    Write-Info "exe sha256:     $exeSha"
    Write-Info "fixture:        $FixturePath ($($fixtureItem.Length) bytes)"
    Write-Info "data dir:       $DataDirectory"
    Write-Info "webview folder: $WebViewDirectory"
    Write-Info "CDP port:       $Port"

    $proc = Start-Process -FilePath $ExePath -PassThru -WindowStyle Normal
    Write-Info "started PID $($proc.Id); waiting up to $StartupTimeoutSeconds s for the CDP endpoint..."

    $deadline = (Get-Date).AddSeconds($StartupTimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) {
            Fail "ReadLadder exited before the CDP endpoint became ready (exit code $($proc.ExitCode))."
        }
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/json/list" -UseBasicParsing -TimeoutSec 2
            if ([int]$resp.StatusCode -eq 200) {
                $cdpTargetsJson = [string]$resp.Content
                $cdpReady = $true
                break
            }
        } catch {
            # endpoint not up yet
        }
        Start-Sleep -Milliseconds 500
    }
    if (-not $cdpReady) {
        Fail "CDP endpoint 127.0.0.1:$Port did not become ready within $StartupTimeoutSeconds s."
    }
    Write-Ok 'CDP endpoint is ready'

    # Native window title (from tauri.conf app.windows[0].title). The document
    # title is localized (see app/index.html) and is asserted by the probe;
    # this is the separate OS window caption check.
    $titleDeadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $titleDeadline) {
        try {
            $proc.Refresh()
            $mainWindowTitle = [string]$proc.MainWindowTitle
        } catch {
            $mainWindowTitle = ''
        }
        if (-not [string]::IsNullOrWhiteSpace($mainWindowTitle)) { break }
        Start-Sleep -Milliseconds 400
    }
    $mainWindowTitleOk = ($mainWindowTitle -eq $mainWindowTitleExpected)
    Write-Info "native window title: '$mainWindowTitle' (expected '$mainWindowTitleExpected')"
    Start-Sleep -Milliseconds 1500

    $probeArgs = @(
        $probeScript,
        '--port', "$Port",
        '--out-dir', $OutputDirectory,
        '--fixture', $FixturePath,
        '--expect-width', '1320',
        '--expect-height', '840'
    )
    Write-Section 'Running v08-runtime-probe.mjs'
    $prevProbeEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $probeLines = @()
    try {
        $probeLines = @(& $nodePath @probeArgs 2>&1 | ForEach-Object { "$_" })
        $probeExit = $LASTEXITCODE
    } catch {
        $probeLines = @("probe invocation failed: $($_.Exception.Message)")
        $probeExit = 99
    } finally {
        $ErrorActionPreference = $prevProbeEap
    }
    foreach ($line in $probeLines) { Write-Host $line }
    Write-Utf8TextNoBom -Path (Join-Path $OutputDirectory 'runtime-probe.log') -Text (($probeLines -join "`n") + "`n")
}
catch {
    $appStartError = $_.Exception.Message
    Write-Host "runtime probe launcher error: $appStartError"
}
finally {
    # Stop the app (and its WebView2 children) before recording state.
    $killed = $false
    if ($null -ne $proc) {
        try {
            if (-not $proc.HasExited) {
                $null = & taskkill.exe /PID $proc.Id /T /F 2>&1
                $killed = $true
                $null = $proc.WaitForExit(8000)
            }
        } catch {
            # best effort; record the error below if the process is still alive
        }
    }
    Start-Sleep -Milliseconds 800

    $appStillRunning = $false
    if ($null -ne $proc) {
        try { $appStillRunning = -not $proc.HasExited } catch { $appStillRunning = $false }
    }

    $dataFiles = @()
    if (Test-Path -LiteralPath $DataDirectory) {
        $dataFiles = @(Get-ChildItem -LiteralPath $DataDirectory -Recurse -File -ErrorAction SilentlyContinue |
            ForEach-Object { $_.FullName.Substring($DataDirectory.Length).TrimStart('\') })
    }

    $launch = [ordered]@{
        generated_at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
        launcher = 'app/scripts/release/run-v08-runtime-probe.ps1'
        exe = [ordered]@{
            path = $ExePath
            filename = $exeItem.Name
            bytes = [long]$exeItem.Length
            sha256 = $exeSha
            product_version = [string]$exeVersion.ProductVersion
            file_version = [string]$exeVersion.FileVersion
            product_name = [string]$exeVersion.ProductName
        }
        fixture = [ordered]@{
            path = $FixturePath
            filename = $fixtureItem.Name
            bytes = [long]$fixtureItem.Length
            sha256 = $fixtureSha
        }
        cdp_port = $Port
        data_directory = $DataDirectory
        webview_user_data_folder = $WebViewDirectory
        environment = [ordered]@{
            RESEARCH_READER_DATA_DIR = $DataDirectory
            WEBVIEW2_USER_DATA_FOLDER = $WebViewDirectory
            WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $debugArgs
        }
        cdp_ready = $cdpReady
        main_window_title = $mainWindowTitle
        main_window_title_expected = $mainWindowTitleExpected
        main_window_title_ok = $mainWindowTitleOk
        launcher_checks = @(
            [ordered]@{ id = 'cdp_ready'; passed = $cdpReady; detail = "127.0.0.1:$Port/json/list responded 200" },
            [ordered]@{ id = 'native_window_title'; passed = $mainWindowTitleOk; detail = "MainWindowTitle='$mainWindowTitle' expected='$mainWindowTitleExpected'" }
        )
        probe_exit_code = $probeExit
        probe_log = 'runtime-probe.log'
        probe_result = 'runtime-probe.json'
        app_killed = $killed
        app_still_running = $appStillRunning
        data_directory_file_count = $dataFiles.Count
        data_directory_files = @($dataFiles | Select-Object -First 60)
        error = $appStartError
    }
    $launchJson = ($launch | ConvertTo-Json -Depth 8) + "`n"
    Write-Utf8TextNoBom -Path (Join-Path $OutputDirectory 'runtime-launch.json') -Text $launchJson

    # Restore the caller's environment.
    $env:RESEARCH_READER_DATA_DIR = $prevData
    $env:WEBVIEW2_USER_DATA_FOLDER = $prevWebView
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $prevArgs

    if ($RemoveDirectories) {
        try { Remove-Item -LiteralPath $DataDirectory -Recurse -Force -ErrorAction SilentlyContinue } catch { }
        try { Remove-Item -LiteralPath $WebViewDirectory -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }

    Write-Host ''
    Write-Host "runtime-launch.json: $(Join-Path $OutputDirectory 'runtime-launch.json')"
    Write-Host "data directory files: $($dataFiles.Count)"
    if ($appStillRunning) { Write-Host 'WARNING: the app process is still running after taskkill.' }
}

if ($null -ne $appStartError) {
    Write-Host 'V08 RUNTIME PROBE LAUNCH: FAIL'
    exit 1
}
if ($probeExit -eq 0 -and $cdpReady -and $mainWindowTitleOk) {
    Write-Host 'V08 RUNTIME PROBE LAUNCH: PASS'
    exit 0
}
Write-Host 'V08 RUNTIME PROBE LAUNCH: FAIL'
exit 1
