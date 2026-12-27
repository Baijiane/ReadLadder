#requires -Version 5.1
<#
.SYNOPSIS
    Local packaging helper for the v0.8 final Windows build.

.DESCRIPTION
    Runs the same production Tauri build path as the developer machine
    (app/scripts/package.ps1 -> npm run tauri build), then stages the resulting
    NSIS installer, a portable EXE ZIP and the Chinese install-and-try README
    in delivery/v0.8/ together with SHA256SUMS.txt.

    It also writes machine-readable evidence to
    docs/evidence/v0.8-ui/package/ and validates the static artifact contract:
      * the app version is 0.8.0 (package.json = tauri.conf.json = Cargo.toml);
      * the NSIS install mode is perMachine (double-click raises UAC);
      * the product / window title / main binary are ReadLadder and the icon
        set was regenerated from the user's SVG;
      * the NSIS user interface is Simplified Chinese only
        (languages=[SimpChinese], generated SimpChinese.nsh);
      * the generated installer.nsi really defines INSTALLMODE "perMachine";
      * both PE files are unsigned (Authenticode NotSigned) - nothing here
        claims a signature;
      * ProductName / ProductVersion / FileVersion match the app version;
      * copied delivery hashes match the build outputs.
      * the delivery README is rendered from v08-installation-readme.md.

    This helper is for the local delivery only. It does not contact
    GitHub and does not replace the release workflow in .github/workflows.
    It never executes the installer: installation remains a manual user step.

    Only Windows PowerShell 5.1 syntax is used.
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = '',
    [string]$DeliveryDirectory = '',
    [string]$EvidenceDirectory = '',
    [string]$GitHubOwner = 'Baijiane',
    [string]$ExpectedVersion = '0.8.0',
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$helperDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $helperDir))
}
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
if ([string]::IsNullOrWhiteSpace($DeliveryDirectory)) {
    $DeliveryDirectory = Join-Path $RepoRoot 'delivery\v0.8'
}
if ([string]::IsNullOrWhiteSpace($EvidenceDirectory)) {
    $EvidenceDirectory = Join-Path $RepoRoot 'docs\evidence\v0.8-ui\package'
}
$DeliveryDirectory = [System.IO.Path]::GetFullPath($DeliveryDirectory)
$EvidenceDirectory = [System.IO.Path]::GetFullPath($EvidenceDirectory)

. (Join-Path $helperDir 'release-common.ps1')

$script:Checks = New-Object System.Collections.Generic.List[object]
function Add-PreviewCheck {
    param(
        [Parameter(Mandatory = $true)][string]$Id,
        [Parameter(Mandatory = $true)][bool]$Passed,
        [Parameter(Mandatory = $true)][string]$Detail
    )
    $script:Checks.Add([ordered]@{ id = $Id; passed = $Passed; detail = $Detail })
    if ($Passed) { Write-Ok ("{0}: {1}" -f $Id, $Detail) }
    else { Fail ("check '{0}' failed: {1}" -f $Id, $Detail) }
}

function Get-RepoRelativePath {
    param([Parameter(Mandatory = $true)][string]$Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    $prefix = $RepoRoot.TrimEnd('\') + '\'
    if ($full.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $full.Substring($prefix.Length).Replace('\', '/')
    }
    return $full.Replace('\', '/')
}

function Get-VersionInfoRecord {
    param([Parameter(Mandatory = $true)][string]$Path)
    $info = (Get-Item -LiteralPath $Path).VersionInfo
    return [ordered]@{
        product_name      = [string]$info.ProductName
        product_version   = [string]$info.ProductVersion
        file_version      = [string]$info.FileVersion
        file_description  = [string]$info.FileDescription
        company_name      = [string]$info.CompanyName
        original_filename = [string]$info.OriginalFilename
        internal_name     = [string]$info.InternalName
    }
}

function Assert-PeVersionRecord {
    param(
        [Parameter(Mandatory = $true)]$Record,
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$ExpectedProductName,
        [Parameter(Mandatory = $true)][string]$ExpectedVersion
    )
    if ($Record.product_name -cne $ExpectedProductName) {
        Fail ("{0}: ProductName is '{1}', expected '{2}'." -f $Label, $Record.product_name, $ExpectedProductName)
    }
    if ($Record.product_version -ne $ExpectedVersion) {
        Fail ("{0}: ProductVersion is '{1}', expected '{2}'." -f $Label, $Record.product_version, $ExpectedVersion)
    }
    $pattern = '^' + [regex]::Escape($ExpectedVersion) + '(\.0+)?$'
    if ($Record.file_version -notmatch $pattern) {
        Fail ("{0}: FileVersion is '{1}', expected '{2}' (optionally with a .0 suffix)." -f $Label, $Record.file_version, $ExpectedVersion)
    }
    return $true
}

function Read-TextAutoEncoding {
    param([Parameter(Mandatory = $true)][string]$Path)
    $bytes = [System.IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) {
        return [System.Text.Encoding]::Unicode.GetString($bytes, 2, $bytes.Length - 2)
    }
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
        return [System.Text.Encoding]::UTF8.GetString($bytes, 3, $bytes.Length - 3)
    }
    try {
        $strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
        return $strictUtf8.GetString($bytes)
    } catch {
        return [System.Text.Encoding]::Default.GetString($bytes)
    }
}

Write-Section 'v0.8 final local packaging helper'

# ---------------------------------------------------------------------------
# 1. Source / configuration contract
# ---------------------------------------------------------------------------
$versions = Get-ProjectVersions -RepoRoot $RepoRoot
$version = [string]$versions.PackageVersion
$productName = [string]$versions.ProductName
if ($versions.PackageVersion -ne $versions.TauriVersion -or $versions.PackageVersion -ne $versions.CargoVersion) {
    Fail ("Version mismatch: package.json={0}, tauri.conf.json={1}, Cargo.toml={2}." -f $versions.PackageVersion, $versions.TauriVersion, $versions.CargoVersion)
}
if ($productName -cne 'ReadLadder') { Fail "productName is '$productName', expected 'ReadLadder'." }
if ($version -ne $ExpectedVersion) { Fail ("App version is '{0}', expected '{1}' for the v0.8 delivery." -f $version, $ExpectedVersion) }

$appDir = Join-Path $RepoRoot 'app'
$tauriConfPath = Join-Path $appDir 'src-tauri\tauri.conf.json'
$tauriConf = Read-JsonFile -Path $tauriConfPath
$configInstallMode = [string]$tauriConf.bundle.windows.nsis.installMode
$configWebviewMode = [string]$tauriConf.bundle.windows.webviewInstallMode.type
$window0 = @($tauriConf.app.windows)[0]
$windowTitle = [string]$window0.title
$windowWidth = [int]$window0.width
$windowHeight = [int]$window0.height
$windowMinWidth = [int]$window0.minWidth
$windowMinHeight = [int]$window0.minHeight
$mainBinaryName = [string]$tauriConf.mainBinaryName
$nsisLanguages = @($tauriConf.bundle.windows.nsis.languages | ForEach-Object { [string]$_ })
$nsisDisplayLanguageSelector = [bool]$tauriConf.bundle.windows.nsis.displayLanguageSelector
$nsisInstallerIcon = [string]$tauriConf.bundle.windows.nsis.installerIcon
$nsisUninstallerIcon = [string]$tauriConf.bundle.windows.nsis.uninstallerIcon
$iconDir = Join-Path $appDir 'src-tauri\icons'
$iconFiles = @('icon.ico', '32x32.png', '128x128.png', '128x128@2x.png')
$missingIcons = @($iconFiles | Where-Object { -not (Test-Path -LiteralPath (Join-Path $iconDir $_) -PathType Leaf) })
$iconIcoMagic = ''
$iconIcoPath = Join-Path $iconDir 'icon.ico'
if (Test-Path -LiteralPath $iconIcoPath -PathType Leaf) {
    $icoBytes = [System.IO.File]::ReadAllBytes($iconIcoPath)
    if ($icoBytes.Length -ge 4) { $iconIcoMagic = ('{0:X2}{1:X2}{2:X2}{3:X2}' -f $icoBytes[0], $icoBytes[1], $icoBytes[2], $icoBytes[3]) }
}

if ($configInstallMode -ne 'perMachine') {
    Fail ("bundle.windows.nsis.installMode is '{0}', expected 'perMachine' for the v0.8 delivery (UAC-elevated install path)." -f $configInstallMode)
}
if ($windowTitle -cne 'ReadLadder') { Fail "window title is '$windowTitle', expected 'ReadLadder'." }
if ($windowWidth -ne 1320 -or $windowHeight -ne 840) { Fail "window default is ${windowWidth}x${windowHeight}, expected 1320x840 (fits the 1440x912 work area with chrome)." }
if ($windowMinWidth -ne 1100 -or $windowMinHeight -ne 720) { Fail "window minimum is ${windowMinWidth}x${windowMinHeight}, expected 1100x720." }
if ($mainBinaryName -cne 'ReadLadder') { Fail "mainBinaryName is '$mainBinaryName', expected 'ReadLadder' (renames the built exe to ReadLadder.exe)." }
if ($nsisLanguages.Count -ne 1 -or $nsisLanguages[0] -cne 'SimpChinese') { Fail ("bundle.windows.nsis.languages is [{0}], expected [SimpChinese] for the all-Chinese installer." -f ($nsisLanguages -join ', ')) }
if ($nsisDisplayLanguageSelector) { Fail 'bundle.windows.nsis.displayLanguageSelector must be false for the single-language Chinese installer.' }
if ([string]::IsNullOrWhiteSpace($nsisInstallerIcon) -or [string]::IsNullOrWhiteSpace($nsisUninstallerIcon)) { Fail 'bundle.windows.nsis.installerIcon / uninstallerIcon must be set for the ReadLadder brand icon.' }
if ($missingIcons.Count -gt 0) { Fail ("Missing app icon files in {0}: {1}" -f $iconDir, ($missingIcons -join ', ')) }
if ($iconIcoMagic -ne '00000100') { Fail ("icons/icon.ico does not start with the ICO magic 00000100 (got '{0}')." -f $iconIcoMagic) }
Add-PreviewCheck -Id 'config_install_mode_per_machine' -Passed $true -Detail ("tauri.conf.json bundle.windows.nsis.installMode={0}" -f $configInstallMode)
Add-PreviewCheck -Id 'config_window_identity' -Passed $true -Detail ("title='{0}' default={1}x{2} min={3}x{4}" -f $windowTitle, $windowWidth, $windowHeight, $windowMinWidth, $windowMinHeight)
Add-PreviewCheck -Id 'app_version' -Passed ($version -eq $ExpectedVersion) -Detail ("package.json=tauri.conf.json=Cargo.toml={0} (expected {1})" -f $version, $ExpectedVersion)
Add-PreviewCheck -Id 'config_main_binary_name' -Passed $true -Detail ("mainBinaryName={0} (bundled exe ReadLadder.exe; Cargo [[bin]] stays research-reader)" -f $mainBinaryName)
Add-PreviewCheck -Id 'config_nsis_chinese' -Passed $true -Detail ("languages=[{0}] displayLanguageSelector={1} installerIcon={2} uninstallerIcon={3}" -f ($nsisLanguages -join ', '), $nsisDisplayLanguageSelector, $nsisInstallerIcon, $nsisUninstallerIcon)
Add-PreviewCheck -Id 'config_app_icons' -Passed $true -Detail ("icon.ico magic={0}; {1} required icon files present in src-tauri/icons" -f $iconIcoMagic, $iconFiles.Count)

New-Item -ItemType Directory -Force -Path $DeliveryDirectory | Out-Null
New-Item -ItemType Directory -Force -Path $EvidenceDirectory | Out-Null

# ---------------------------------------------------------------------------
# 2. Production build via app/scripts/package.ps1 (PowerShell 5.1)
# ---------------------------------------------------------------------------
$buildLogPath = Join-Path $EvidenceDirectory 'build.log'
$buildStartedUtc = (Get-Date).ToUniversalTime()
$buildStartedAt = $buildStartedUtc.ToString('yyyy-MM-ddTHH:mm:ssZ')
$buildExitCode = $null
$buildDurationSeconds = $null
$buildFinishedAt = $null
$buildSkipped = [bool]$SkipBuild

if (-not $SkipBuild) {
    Write-Section 'Running production build: app/scripts/package.ps1'
    $packageScript = Join-Path $RepoRoot 'app\scripts\package.ps1'
    if (-not (Test-Path -LiteralPath $packageScript -PathType Leaf)) { Fail "Missing build wrapper: $packageScript" }
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $stdoutPath = Join-Path $env:TEMP ("rr-preview-build-{0}-stdout.log" -f $PID)
    $stderrPath = Join-Path $env:TEMP ("rr-preview-build-{0}-stderr.log" -f $PID)
    foreach ($p in @($stdoutPath, $stderrPath)) { if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force } }
    $argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $packageScript + '"'
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $proc = Start-Process -FilePath $psExe -ArgumentList $argLine -WorkingDirectory $RepoRoot -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -NoNewWindow -PassThru -Wait
    $sw.Stop()
    $buildDurationSeconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    $buildExitCode = [int]$proc.ExitCode
    $buildFinishedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $outText = ''
    $errText = ''
    if (Test-Path -LiteralPath $stdoutPath) { $outText = Read-TextAutoEncoding -Path $stdoutPath }
    if (Test-Path -LiteralPath $stderrPath) { $errText = Read-TextAutoEncoding -Path $stderrPath }
    $combined = @(
        '=== app/scripts/package.ps1 -> npm run tauri build ===',
        ('started_at: ' + $buildStartedAt),
        ('finished_at: ' + $buildFinishedAt),
        ('exit_code: ' + $buildExitCode),
        ('duration_seconds: ' + $buildDurationSeconds),
        '',
        '=== stdout ===',
        $outText,
        '=== stderr ===',
        $errText
    ) -join "`n"
    Write-Utf8TextNoBom -Path $buildLogPath -Text ($combined + "`n")
    foreach ($p in @($stdoutPath, $stderrPath)) { if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force } }
    Write-Info ("build exit code: {0}; duration: {1}s; log: {2}" -f $buildExitCode, $buildDurationSeconds, $buildLogPath)
    if ($buildExitCode -ne 0) {
        $tail = @($outText -split "`n" | Select-Object -Last 25) -join "`n"
        Write-Host $tail
        Fail ("Production build FAILED with exit code {0}. See {1}" -f $buildExitCode, $buildLogPath)
    }
    Add-PreviewCheck -Id 'production_build_exit_zero' -Passed $true -Detail ("exit_code=0 duration={0}s log={1}" -f $buildDurationSeconds, (Get-RepoRelativePath -Path $buildLogPath))
} else {
    Write-Info '-SkipBuild supplied: reusing the existing build output, no build was executed.'
    if (-not (Test-Path -LiteralPath $buildLogPath)) { Write-Info 'no previous build.log present' }
}

# ---------------------------------------------------------------------------
# 3. Locate the build outputs
# ---------------------------------------------------------------------------
$cargoTargetDir = [Environment]::GetEnvironmentVariable('CARGO_TARGET_DIR')
if ([string]::IsNullOrWhiteSpace($cargoTargetDir)) {
    $volumeRoot = [System.IO.Path]::GetPathRoot($RepoRoot)
    # app/scripts/lib/toolchain.ps1 still derives the shared target directory
    # from the historical data folder name; the build itself sets this env var.
    $cargoTargetDir = Join-Path (Join-Path $volumeRoot 'ResearchReaderData') 'cargo-target'
}
$releaseDir = Join-Path $cargoTargetDir 'release'
$expectedInstaller = Join-Path $releaseDir "bundle\nsis\${productName}_${version}_x64-setup.exe"

# tauri.conf.json sets mainBinaryName "ReadLadder": tauri build renames the
# built binary to ReadLadder.exe for the bundle. Cargo's own [[bin]] name stays
# "research-reader"; accept both names defensively and record whichever exists.
$exeSearchDirs = @($releaseDir, (Join-Path $appDir 'src-tauri\target\release'))
$exeCandidateNames = @('ReadLadder.exe', 'research-reader.exe')
$exePath = $null
foreach ($dir in $exeSearchDirs) {
    foreach ($name in $exeCandidateNames) {
        $candidate = Join-Path $dir $name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $exePath = $candidate; break }
    }
    if ($exePath) { break }
}
if (-not $exePath) { Fail ("Could not find the built executable. Tried ReadLadder.exe and research-reader.exe in {0} and app\src-tauri\target\release." -f $releaseDir) }

$installerPath = $null
if (Test-Path -LiteralPath $expectedInstaller -PathType Leaf) { $installerPath = $expectedInstaller }
else {
    $nsisSearchDirs = @((Join-Path $releaseDir 'bundle\nsis'), (Join-Path $appDir 'src-tauri\target\release\bundle\nsis'))
    $found = @()
    foreach ($dir in $nsisSearchDirs) {
        if (Test-Path -LiteralPath $dir -PathType Container) {
            $found += @(Get-ChildItem -LiteralPath $dir -Filter '*setup.exe' -File -ErrorAction SilentlyContinue)
        }
    }
    if ($found.Count -eq 1) { $installerPath = $found[0].FullName }
}
if (-not $installerPath) { Fail ("Could not uniquely locate the NSIS installer (expected {0})." -f $expectedInstaller) }

if (-not $SkipBuild) {
    $exeItem = Get-Item -LiteralPath $exePath
    $installerItem = Get-Item -LiteralPath $installerPath
    if ($exeItem.LastWriteTimeUtc -lt $buildStartedUtc.AddSeconds(-10)) {
        Fail ("Built executable was not rewritten by this build ({0} last write {1:o}, build started {2:o}). The build may not have picked up the new frontend." -f $exePath, $exeItem.LastWriteTimeUtc, $buildStartedUtc)
    }
    if ($installerItem.LastWriteTimeUtc -lt $buildStartedUtc.AddSeconds(-10)) {
        Fail ("NSIS installer was not rewritten by this build ({0} last write {1:o}, build started {2:o})." -f $installerPath, $installerItem.LastWriteTimeUtc, $buildStartedUtc)
    }
    Add-PreviewCheck -Id 'outputs_written_by_this_build' -Passed $true -Detail ("exe={0:o} installer={1:o}" -f $exeItem.LastWriteTimeUtc, $installerItem.LastWriteTimeUtc)
}

$installerName = Split-Path -Leaf $installerPath
$exeName = Split-Path -Leaf $exePath
$installerBytes = [long](Get-Item -LiteralPath $installerPath).Length
$exeBytes = [long](Get-Item -LiteralPath $exePath).Length
$installerSha = Get-FileSha256 -Path $installerPath
$exeSha = Get-FileSha256 -Path $exePath
Write-Info ("installer: {0} ({1} bytes) sha256={2}" -f $installerPath, $installerBytes, $installerSha)
Write-Info ("exe:       {0} ({1} bytes) sha256={2}" -f $exePath, $exeBytes, $exeSha)
Add-PreviewCheck -Id 'installer_present' -Passed ($installerBytes -gt 1048576) -Detail ("{0} bytes sha256={1}" -f $installerBytes, $installerSha)
Add-PreviewCheck -Id 'exe_present' -Passed ($exeBytes -gt 1048576) -Detail ("{0} bytes sha256={1}" -f $exeBytes, $exeSha)

# ---------------------------------------------------------------------------
# 4. Static install-mode and signature verification
# ---------------------------------------------------------------------------
$nsiCandidates = @()
$nsisDir = Join-Path $releaseDir 'nsis'
if (Test-Path -LiteralPath $nsisDir -PathType Container) {
    $nsiCandidates = @(Get-ChildItem -LiteralPath $nsisDir -Recurse -Filter 'installer.nsi' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc -Descending)
}
if ($nsiCandidates.Count -eq 0) { Fail "Could not find generated installer.nsi under $nsisDir to verify the effective install mode." }
$nsiPath = $nsiCandidates[0].FullName
$nsiText = Read-Utf8Text -Path $nsiPath
$nsiModeMatch = [regex]::Match($nsiText, '(?m)^\s*!define\s+INSTALLMODE\s+"([^"]+)"\s*$')
if (-not $nsiModeMatch.Success) { Fail "Could not read INSTALLMODE from generated $nsiPath." }
$nsiMode = $nsiModeMatch.Groups[1].Value
$nsiAdminLine = [regex]::Match($nsiText, '(?m)^\s*RequestExecutionLevel\s+admin\s*$')
$nsiUserLine = [regex]::Match($nsiText, '(?m)^\s*RequestExecutionLevel\s+user\s*$')
$nsiUninstallKey = [regex]::Match($nsiText, '(?m)^\s*!define\s+UNINSTKEY\s+"([^"]+)"\s*$')
$uninstallKeyValue = ''
if ($nsiUninstallKey.Success) { $uninstallKeyValue = $nsiUninstallKey.Groups[1].Value }
if ($nsiMode -ne 'perMachine') {
    Fail ("Generated installer.nsi defines INSTALLMODE '{0}', expected 'perMachine'. The installer would not request elevation." -f $nsiMode)
}
Add-PreviewCheck -Id 'generated_nsis_install_mode_per_machine' -Passed $true -Detail ("installer.nsi: !define INSTALLMODE ""{0}""; admin line present={1}; user line present={2}; uninstall key={3}" -f $nsiMode, $nsiAdminLine.Success, $nsiUserLine.Success, $uninstallKeyValue)
$nsiHash = Get-FileSha256 -Path $nsiPath

$nsiMuiLanguages = @()
foreach ($langMatch in [regex]::Matches($nsiText, '(?m)^\s*!insertmacro\s+MUI_LANGUAGE\s+"([^"]+)"\s*$')) {
    $nsiMuiLanguages += $langMatch.Groups[1].Value
}
$nsiMainBinaryMatch = [regex]::Match($nsiText, '(?m)^\s*!define\s+MAINBINARYNAME\s+"([^"]+)"\s*$')
$nsiMainBinaryValue = ''
if ($nsiMainBinaryMatch.Success) { $nsiMainBinaryValue = $nsiMainBinaryMatch.Groups[1].Value }
$nsiInstallerIconMatch = [regex]::Match($nsiText, '(?m)^\s*!define\s+INSTALLERICON\s+"([^"]*)"\s*$')
$nsiInstallerIconValue = ''
if ($nsiInstallerIconMatch.Success) { $nsiInstallerIconValue = $nsiInstallerIconMatch.Groups[1].Value }
$nsiLangIncludeMatch = [regex]::Match($nsiText, '(?m)^\s*!include\s+"([^"]*SimpChinese\.nsh)"\s*$')
$nsiLangFilePath = Join-Path (Split-Path -Parent $nsiPath) 'SimpChinese.nsh'
$nsiLangFileExists = Test-Path -LiteralPath $nsiLangFilePath -PathType Leaf
$nsiLangFileBytes = 0
$nsiLangFileSha = ''
$nsiLangStringCount = 0
$nsiLangHasChinese = $false
if ($nsiLangFileExists) {
    $nsiLangFileBytes = [long](Get-Item -LiteralPath $nsiLangFilePath).Length
    $nsiLangFileSha = Get-FileSha256 -Path $nsiLangFilePath
    $nsiLangText = Read-Utf8Text -Path $nsiLangFilePath
    $nsiLangStringCount = @([regex]::Matches($nsiLangText, '(?m)^\s*LangString\s+\w+\s+\$\{LANG_SIMPCHINESE\}\s+"')).Count
    $nsiLangHasChinese = [regex]::IsMatch($nsiLangText, '[\u4e00-\u9fff]')
}
$nsiChineseOk = ($nsiMuiLanguages.Count -eq 1 -and $nsiMuiLanguages[0] -eq 'SimpChinese' -and $nsiLangIncludeMatch.Success -and $nsiLangFileExists -and $nsiLangStringCount -ge 20 -and $nsiLangHasChinese)
if (-not $nsiChineseOk) {
    Fail ("Generated installer.nsi is not an all-Chinese NSIS script (MUI_LANGUAGE=[{0}], SimpChinese.nsh include={1}, file exists={2}, LangStrings={3}, has Chinese={4})." -f ($nsiMuiLanguages -join ', '), $nsiLangIncludeMatch.Success, $nsiLangFileExists, $nsiLangStringCount, $nsiLangHasChinese)
}
Add-PreviewCheck -Id 'generated_nsis_simpchinese' -Passed $true -Detail ("MUI_LANGUAGE=[{0}]; include SimpChinese.nsh={1}; {2} bytes sha256={3}; LangString count={4}; Chinese text={5}" -f ($nsiMuiLanguages -join ', '), $nsiLangIncludeMatch.Success, $nsiLangFileBytes, $nsiLangFileSha, $nsiLangStringCount, $nsiLangHasChinese)

$nsiIconPath = $nsiInstallerIconValue
if ($nsiIconPath -and -not [System.IO.Path]::IsPathRooted($nsiIconPath)) { $nsiIconPath = Join-Path $appDir $nsiIconPath }
$nsiIconOk = ($nsiIconPath -ne '' -and (Test-Path -LiteralPath $nsiIconPath -PathType Leaf))
$nsiBrandOk = ($nsiMainBinaryValue -ceq 'ReadLadder' -and $nsiIconOk)
if (-not $nsiBrandOk) {
    Fail ("Generated installer.nsi does not carry the ReadLadder brand (MAINBINARYNAME='{0}', INSTALLERICON='{1}')." -f $nsiMainBinaryValue, $nsiInstallerIconValue)
}
Add-PreviewCheck -Id 'generated_nsis_mainbinary_and_icon' -Passed $true -Detail ("MAINBINARYNAME='{0}'; INSTALLERICON exists={1} ({2})" -f $nsiMainBinaryValue, $nsiIconOk, $nsiInstallerIconValue)

$installerSig = Assert-SignaturePolicy -Path $installerPath -ExpectedStatus unsigned
$exeSig = Assert-SignaturePolicy -Path $exePath -ExpectedStatus unsigned
Add-PreviewCheck -Id 'installer_authenticode_unsigned' -Passed $true -Detail ("Get-AuthenticodeSignature Status={0} (no signature is fabricated; this build is unsigned)" -f $installerSig.status)
Add-PreviewCheck -Id 'exe_authenticode_unsigned' -Passed $true -Detail ("Get-AuthenticodeSignature Status={0}" -f $exeSig.status)

$installerPe = Get-VersionInfoRecord -Path $installerPath
$exePe = Get-VersionInfoRecord -Path $exePath
[void](Assert-PeVersionRecord -Record $installerPe -Label 'installer' -ExpectedProductName $productName -ExpectedVersion $version)
[void](Assert-PeVersionRecord -Record $exePe -Label 'exe' -ExpectedProductName $productName -ExpectedVersion $version)
Add-PreviewCheck -Id 'installer_pe_version' -Passed $true -Detail ("ProductName={0}; ProductVersion={1}; FileVersion={2}" -f $installerPe.product_name, $installerPe.product_version, $installerPe.file_version)
Add-PreviewCheck -Id 'exe_pe_version' -Passed $true -Detail ("ProductName={0}; ProductVersion={1}; FileVersion={2}" -f $exePe.product_name, $exePe.product_version, $exePe.file_version)

# ---------------------------------------------------------------------------
# 5. Stage the delivery folder
# ---------------------------------------------------------------------------
Write-Section 'Staging delivery artifacts'
$deliveryInstaller = Join-Path $DeliveryDirectory $installerName
Copy-Item -LiteralPath $installerPath -Destination $deliveryInstaller -Force
$deliveryInstallerSha = Get-FileSha256 -Path $deliveryInstaller
if ($deliveryInstallerSha -ne $installerSha) { Fail "Copied installer hash mismatch: $deliveryInstallerSha != $installerSha" }
Add-PreviewCheck -Id 'delivery_installer_copy' -Passed $true -Detail ("{0} sha256={1}" -f (Get-RepoRelativePath -Path $deliveryInstaller), $deliveryInstallerSha)

# Portable fallback: a self-contained exe (knowledge pack and frontend are embedded).
$portableZipName = "ReadLadder_${version}_x64-portable.zip"
$portableZipPath = Join-Path $DeliveryDirectory $portableZipName
$stagingDir = Join-Path $env:TEMP ("rr-preview-portable-{0}" -f [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null
try {
    Copy-Item -LiteralPath $exePath -Destination (Join-Path $stagingDir $exeName) -Force
    $portableNote = @(
        'ReadLadder portable fallback (v0.8 final)',
        '',
        ('Run ' + $exeName + ' directly. No installation is performed.'),
        'This fallback does not install the WebView2 bootstrapper: the Microsoft Edge',
        'WebView2 Runtime must already be present (Windows 11 normally includes it).',
        '',
        'User data by default lives in %APPDATA%\com.researchreader.app (shared with the',
        'installed build). To use an isolated data directory, set RESEARCH_READER_DATA_DIR',
        'to an absolute path before launching.',
        '',
        'This executable is UNSIGNED (Authenticode NotSigned) - Windows SmartScreen may warn.',
        'The installer is the primary path; see the delivery README for details.',
        '',
        'Version: ' + $version,
        'Build: ' + $buildFinishedAt
    ) -join "`r`n"
    Write-Utf8TextNoBom -Path (Join-Path $stagingDir 'PORTABLE-README.txt') -Text ($portableNote + "`r`n")
    if (Test-Path -LiteralPath $portableZipPath) { Remove-Item -LiteralPath $portableZipPath -Force }
    Compress-Archive -Path (Join-Path $stagingDir '*') -DestinationPath $portableZipPath -CompressionLevel Optimal
} finally {
    if (Test-Path -LiteralPath $stagingDir) { Remove-Item -LiteralPath $stagingDir -Recurse -Force }
}
$portableZipBytes = [long](Get-Item -LiteralPath $portableZipPath).Length
$portableZipSha = Get-FileSha256 -Path $portableZipPath

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipEntryRecords = @()
$zip = [System.IO.Compression.ZipFile]::OpenRead($portableZipPath)
try {
    foreach ($entry in $zip.Entries) {
        $zipEntryRecords += [ordered]@{ name = $entry.FullName; bytes = [long]$entry.Length }
    }
} finally { $zip.Dispose() }
$zipHasExe = @($zipEntryRecords | Where-Object { $_.name -eq $exeName }).Count -eq 1
$zipEntryText = @($zipEntryRecords | ForEach-Object { "{0} ({1})" -f $_.name, $_.bytes }) -join ', '
Add-PreviewCheck -Id 'portable_zip_contents' -Passed $zipHasExe -Detail ("entries: {0}" -f $zipEntryText)

# 4b. latest.json: update-feed asset (publish owner, UTF-8 without BOM)
Write-Section 'Writing latest.json (update feed asset)'
$latestJsonName = 'latest.json'
$latestJsonPath = Join-Path $DeliveryDirectory $latestJsonName
$updateNotes = 'ReadLadder 0.8.0：ReadLadder 新名称与图标、安装界面全中文、自动检查更新（首个正式版）。'
$latestJsonObject = [ordered]@{
    version    = $version
    notes      = $updateNotes
    releaseUrl = "https://github.com/${GitHubOwner}/ReadLadder/releases/tag/v${version}"
    assets     = @(
        [ordered]@{
            name   = $installerName
            url    = "https://github.com/${GitHubOwner}/ReadLadder/releases/download/v${version}/${installerName}"
            size   = [long]$installerBytes
            sha256 = $installerSha
        }
    )
}
$latestJsonText = ($latestJsonObject | ConvertTo-Json -Depth 8) + "`n"
Write-Utf8TextNoBom -Path $latestJsonPath -Text $latestJsonText
$latestJsonBytes = [System.IO.File]::ReadAllBytes($latestJsonPath)
$latestHasBom = ($latestJsonBytes.Length -ge 3 -and $latestJsonBytes[0] -eq 0xEF -and $latestJsonBytes[1] -eq 0xBB -and $latestJsonBytes[2] -eq 0xBF)
$latestReadBack = [System.Text.Encoding]::UTF8.GetString($latestJsonBytes)
$latestParsed = $null
try { $latestParsed = $latestReadBack | ConvertFrom-Json } catch { $latestParsed = $null }
$latestOk = (-not $latestHasBom) -and ($null -ne $latestParsed) -and ([string]$latestParsed.version -ceq $version) -and ([string]$latestParsed.releaseUrl -ceq "https://github.com/${GitHubOwner}/ReadLadder/releases/tag/v${version}") -and (@($latestParsed.assets).Count -eq 1) -and ([string]$latestParsed.assets[0].name -ceq $installerName) -and ([string]$latestParsed.assets[0].sha256 -ceq $installerSha) -and ([long]$latestParsed.assets[0].size -eq [long]$installerBytes) -and ([string]$latestParsed.assets[0].url -ceq "https://github.com/${GitHubOwner}/ReadLadder/releases/download/v${version}/${installerName}")
if (-not $latestOk) { Fail ("latest.json read-back validation failed (BOM={0})." -f $latestHasBom) }
$latestJsonBytesLen = [long]$latestJsonBytes.Length
$latestJsonSha = Get-FileSha256 -Path $latestJsonPath
Add-PreviewCheck -Id 'latest_json_written' -Passed $true -Detail ("{0} ({1} bytes, sha256={2}; UTF-8 without BOM; owner {3}; version + installer sha256/size match the final installer)" -f (Get-RepoRelativePath -Path $latestJsonPath), $latestJsonBytesLen, $latestJsonSha, $GitHubOwner)

$sha256SumsPath = Join-Path $DeliveryDirectory 'SHA256SUMS.txt'
$sha256SumsText = @(
    ("{0}  {1}" -f $deliveryInstallerSha, $installerName),
    ("{0}  {1}" -f $portableZipSha, $portableZipName),
    ("{0}  {1}" -f $latestJsonSha, $latestJsonName)
) -join "`n"
Write-Utf8TextNoBom -Path $sha256SumsPath -Text ($sha256SumsText + "`n")
$shaReadBack = Read-Utf8Text -Path $sha256SumsPath
$shaLines = @($shaReadBack -split "`n" | Where-Object { $_.Trim().Length -gt 0 })
$shaOk = ($shaLines.Count -eq 3)
if ($shaOk) {
    $expectedLine1 = "{0}  {1}" -f $deliveryInstallerSha, $installerName
    $expectedLine2 = "{0}  {1}" -f $portableZipSha, $portableZipName
    $expectedLine3 = "{0}  {1}" -f $latestJsonSha, $latestJsonName
    $shaOk = ($shaLines[0] -ceq $expectedLine1 -and $shaLines[1] -ceq $expectedLine2 -and $shaLines[2] -ceq $expectedLine3)
}
Add-PreviewCheck -Id 'sha256sums_written' -Passed $shaOk -Detail ("{0} (3 lines, LF, no BOM: installer + portable zip + latest.json)" -f (Get-RepoRelativePath -Path $sha256SumsPath))

# ---------------------------------------------------------------------------
# 5b. Chinese install-and-try README (rendered from a template)
# ---------------------------------------------------------------------------
Write-Section 'Rendering delivery README'
$readmeTemplatePath = Join-Path $helperDir 'v08-installation-readme.md'
if (-not (Test-Path -LiteralPath $readmeTemplatePath -PathType Leaf)) { Fail "Missing README template: $readmeTemplatePath" }
$readmeName = '安装与试用说明.md'
$readmePath = Join-Path $DeliveryDirectory $readmeName
$invariant = [System.Globalization.CultureInfo]::InvariantCulture
$buildDateText = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')
if ($buildFinishedAt) { $buildDateText = ([string]$buildFinishedAt).Substring(0, 10) }

$readmeTemplate = Read-Utf8Text -Path $readmeTemplatePath
$readmeTokens = [ordered]@{
    '{{VERSION}}'          = $version
    '{{BUILD_DATE}}'       = $buildDateText
    '{{INSTALLER_NAME}}'   = $installerName
    '{{INSTALLER_BYTES}}'  = ([long]$installerBytes).ToString('N0', $invariant)
    '{{INSTALLER_SHA256}}' = $deliveryInstallerSha
    '{{PORTABLE_NAME}}'    = $portableZipName
    '{{PORTABLE_BYTES}}'   = ([long]$portableZipBytes).ToString('N0', $invariant)
    '{{PORTABLE_SHA256}}'  = $portableZipSha
    '{{EXE_NAME}}'         = $exeName
    '{{EXE_BYTES}}'        = ([long]$exeBytes).ToString('N0', $invariant)
    '{{EXE_SHA256}}'       = $exeSha
    '{{LATEST_JSON_SHA256}}' = $latestJsonSha
    '{{LATEST_JSON_BYTES}}'  = ([long]$latestJsonBytesLen).ToString('N0', $invariant)
}
$readmeText = $readmeTemplate
foreach ($token in $readmeTokens.Keys) {
    $readmeText = $readmeText.Replace([string]$token, [string]$readmeTokens[$token])
}
$leftover = [regex]::Match($readmeText, '\{\{[A-Z0-9_]+\}\}')
if ($leftover.Success) { Fail ("Delivery README template has an unreplaced token: {0}" -f $leftover.Value) }
if (-not $readmeText.StartsWith('# ReadLadder ')) { Fail 'Delivery README template does not start with the expected H1 heading.' }
Write-Utf8TextNoBom -Path $readmePath -Text $readmeText
$readmeBytes = [long](Get-Item -LiteralPath $readmePath).Length
$readmeSha = Get-FileSha256 -Path $readmePath
$readmeBack = Read-Utf8Text -Path $readmePath
$readmeOk = ($readmeBack -ceq $readmeText) -and $readmeBytes -gt 4000 -and $readmeText.Contains($deliveryInstallerSha)
if (-not $readmeOk) { Fail ("Delivery README read-back check failed ({0} bytes, sha256={1})." -f $readmeBytes, $readmeSha) }
Add-PreviewCheck -Id 'delivery_readme_written' -Passed $true -Detail ("{0} ({1} bytes, sha256={2}; all placeholders replaced)" -f (Get-RepoRelativePath -Path $readmePath), $readmeBytes, $readmeSha)

# ---------------------------------------------------------------------------
# 6. Frontend dist fingerprint (what UI build was embedded)
# ---------------------------------------------------------------------------
$distDir = Join-Path $appDir 'dist'
$distFiles = @()
if (Test-Path -LiteralPath $distDir -PathType Container) {
    foreach ($f in @(Get-ChildItem -LiteralPath $distDir -Recurse -File | Sort-Object FullName)) {
        $rel = $f.FullName.Substring($distDir.Length).TrimStart('\').Replace('\', '/')
        $distFiles += [ordered]@{ file = $rel; bytes = [long]$f.Length; sha256 = (Get-FileSha256 -Path $f.FullName) }
    }
}
$distIndexPath = Join-Path $distDir 'index.html'
$distIndexSha = ''
if (Test-Path -LiteralPath $distIndexPath -PathType Leaf) { $distIndexSha = Get-FileSha256 -Path $distIndexPath }
Add-PreviewCheck -Id 'frontend_dist_present' -Passed ([bool]($distIndexSha)) -Detail ("{0} dist files, index.html sha256={1}" -f $distFiles.Count, $distIndexSha)

# ---------------------------------------------------------------------------
# 7. Evidence record
# ---------------------------------------------------------------------------
$generatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$evidencePath = Join-Path $EvidenceDirectory 'package-artifact-evidence.json'

$evidence = [ordered]@{
    schema_version       = 1
    kind                 = 'v0.8-final-local-package'
    generated_at         = $generatedAt
    label                = 'v0.8 final (local build; unsigned; not a GitHub release)'
    app_version          = $version
    product_name         = $productName
    bundle_identifier    = [string]$tauriConf.identifier
    build                = [ordered]@{
        skipped               = $buildSkipped
        command               = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File app\scripts\package.ps1'
        inner_command         = 'npm run tauri build (app/scripts/package.ps1 -> npm run tauri build)'
        exit_code             = $buildExitCode
        duration_seconds      = $buildDurationSeconds
        started_at            = $buildStartedAt
        finished_at           = $buildFinishedAt
        log                   = Get-RepoRelativePath -Path $buildLogPath
        evidence_bins_feature = 'not enabled (release build keeps default features only)'
    }
    config               = [ordered]@{
        tauri_conf_path             = 'app/src-tauri/tauri.conf.json'
        tauri_conf_sha256           = (Get-FileSha256 -Path $tauriConfPath)
        window_title                = $windowTitle
        window_width                = $windowWidth
        window_height               = $windowHeight
        window_min_width            = $windowMinWidth
        window_min_height           = $windowMinHeight
        bundle_targets              = @($tauriConf.bundle.targets | ForEach-Object { [string]$_ })
        nsis_install_mode           = $configInstallMode
        webview_install_mode        = $configWebviewMode
        main_binary_name            = $mainBinaryName
        nsis_languages              = $nsisLanguages
        nsis_display_language_selector = $nsisDisplayLanguageSelector
        nsis_installer_icon         = $nsisInstallerIcon
        nsis_uninstaller_icon       = $nsisUninstallerIcon
    }
    install_mode_evidence = [ordered]@{
        generated_nsis_path          = Get-RepoRelativePath -Path $nsiPath
        generated_nsis_sha256        = $nsiHash
        generated_installmode_define = $nsiMode
        request_execution_level_admin_line_present = [bool]$nsiAdminLine.Success
        request_execution_level_user_line_present  = [bool]$nsiUserLine.Success
        uninstall_key_define         = $uninstallKeyValue
        generated_nsis_mainbinaryname = $nsiMainBinaryValue
        generated_nsis_installericon  = $nsiInstallerIconValue
        generated_nsis_mui_languages  = $nsiMuiLanguages
        generated_simpchinese_nsh_path = $nsiLangFilePath
        generated_simpchinese_nsh_sha256 = $nsiLangFileSha
        generated_simpchinese_nsh_langstring_count = $nsiLangStringCount
        rationale                    = 'perMachine uses NSIS RequestExecutionLevel admin: double-click raises UAC and installs in the elevated context reported to succeed for this machine in p7 (where currentUser double-click failed with NSIS temporary-file error). Standard-user install is NOT claimed; interactive installation was NOT run by this helper.'
    }
    artifacts            = [ordered]@{
        installer = [ordered]@{
            filename        = $installerName
            delivery_path   = Get-RepoRelativePath -Path $deliveryInstaller
            build_path      = $installerPath
            bytes           = $installerBytes
            sha256          = $installerSha
            pe              = $installerPe
            authenticode_status = $installerSig.status
        }
        release_exe = [ordered]@{
            filename        = $exeName
            build_path      = $exePath
            bytes           = $exeBytes
            sha256          = $exeSha
            pe              = $exePe
            authenticode_status = $exeSig.status
        }
        portable_zip = [ordered]@{
            filename        = $portableZipName
            delivery_path   = Get-RepoRelativePath -Path $portableZipPath
            bytes           = $portableZipBytes
            sha256          = $portableZipSha
            entries         = $zipEntryRecords
            note            = 'self-contained exe (frontend + bundled knowledge pack embedded); requires WebView2 Runtime already installed; fallback only'
        }
        sha256sums = [ordered]@{
            delivery_path   = Get-RepoRelativePath -Path $sha256SumsPath
            lines           = $shaLines
        }
        latest_json = [ordered]@{
            filename          = $latestJsonName
            delivery_path     = Get-RepoRelativePath -Path $latestJsonPath
            bytes             = $latestJsonBytesLen
            sha256            = $latestJsonSha
            encoding          = 'UTF-8 without BOM'
            owner_placeholder = $false
            owner             = $GitHubOwner
            release_url       = "https://github.com/${GitHubOwner}/ReadLadder/releases/tag/v${version}"
            installer_url     = "https://github.com/${GitHubOwner}/ReadLadder/releases/download/v${version}/${installerName}"
            note              = 'Update-feed fallback asset for the Baijiane/ReadLadder publication; the installer sha256/size in this file match the final unsigned installer.'
        }
        readme = [ordered]@{
            filename        = $readmeName
            delivery_path   = Get-RepoRelativePath -Path $readmePath
            bytes           = $readmeBytes
            sha256          = $readmeSha
        }
    }
    frontend_build       = [ordered]@{
        dist_dir    = 'app/dist'
        index_sha256 = $distIndexSha
        files       = $distFiles
    }
    checks               = $script:Checks
    not_run              = @(
        'Interactive installer double-click / UAC confirmation (agent did not run the installer; installation is left to the user).',
        'Silent perMachine install (/S) into Program Files.',
        'Clean Windows 10/11 VM install/uninstall verification.',
        'Authenticode code signing (this build is unsigned; no SignPath secrets were configured).',
        'Post-install launch of the installed copy (runtime probe launches the built exe directly with an isolated data dir).',
        'Uninstall / upgrade-over-old-version end-to-end flow; Start Menu and desktop shortcut verification.',
        'Real AI provider responses during the runtime probe (the isolated probe profile has no API key; the dev instance used by the lead tested real AI requests separately).',
        'Interactive installer language walk-through (the all-Chinese NSIS pages are verified statically from generated installer.nsi + SimpChinese.nsh; the installer was not executed).',
        'OCR layout-translation and sentence-meaning live paths in the isolated runtime probe (these require a real AI provider / network; not exercised against the probe profile).'
    )
    caveats              = @(
        'The build is UNSIGNED: Get-AuthenticodeSignature reports NotSigned for both installer and exe; Windows SmartScreen may warn.',
        'The previous p7 currentUser installer failed on ordinary double-click in this environment with "NSIS Error: Error writing temporary file"; the admin-elevated install succeeded (user-reported). This delivery uses perMachine so the normal path requests elevation.',
        'If the installer still cannot complete, use the portable ZIP fallback (unzip and run ReadLadder.exe) - noted in the delivery README.',
        'Installation mode evidence is static (tauri.conf.json + generated installer.nsi); the runtime installation outcome depends on the user clicking through UAC.',
        'The NSIS installer UI is Simplified Chinese only (languages=[SimpChinese]); this is verified statically from installer.nsi and the generated SimpChinese.nsh, not by running the installer.',
        'The ReadLadder app icon set was regenerated from the user SVG (C:\Users\xiaomu\Desktop\图片2.svg, 530x557); the old v0.7 icon files were backed up outside the repo first.',
        'The previous v0.7 delivery used version 0.7.0, productName ResearchReader, the same identifier com.researchreader.app and perMachine install mode. This build renames the product to ReadLadder (install dir C:\Program Files\ReadLadder); in-place upgrade over v0.7 and data preservation were not executed in this round.',
        'This is a local production build, not a GitHub Release asset and not code-signed; the v0.8 delivery supersedes v0.7.'
    )
}

$evidenceText = ($evidence | ConvertTo-Json -Depth 14) + "`n"
Write-Utf8TextNoBom -Path $evidencePath -Text $evidenceText
$artifactEvidencePath = Join-Path $EvidenceDirectory 'artifact-evidence.json'
Write-Utf8TextNoBom -Path $artifactEvidencePath -Text $evidenceText
$nsiEvidencePath = Join-Path $EvidenceDirectory 'generated-installer.nsi'
Copy-Item -LiteralPath $nsiPath -Destination $nsiEvidencePath -Force
if ((Get-FileSha256 -Path $nsiEvidencePath) -ne $nsiHash) { Fail 'generated-installer.nsi evidence copy hash mismatch.' }
Write-Section 'v0.8 final packaging summary'
Write-Host ("  delivery dir : {0}" -f $DeliveryDirectory)
Write-Host ("  installer    : {0} ({1} bytes)" -f $installerName, $installerBytes)
Write-Host ("  installer sha: {0}" -f $deliveryInstallerSha)
Write-Host ("  portable zip : {0} ({1} bytes) sha256={2}" -f $portableZipName, $portableZipBytes, $portableZipSha)
Write-Host ("  latest.json  : {0} ({1} bytes) sha256={2}" -f $latestJsonName, $latestJsonBytesLen, $latestJsonSha)
Write-Host ("  readme       : {0} ({1} bytes) sha256={2}" -f $readmeName, $readmeBytes, $readmeSha)
Write-Host ("  evidence     : {0}" -f $evidencePath)
Write-Host ("  checks       : {0} passed" -f $script:Checks.Count)
Write-Host 'PACKAGE V08: PASS'
