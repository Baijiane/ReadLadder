#requires -Version 5.1
<#
.SYNOPSIS
    Build the final release asset set (installer + SHA256SUMS.txt + release-provenance.json).

.DESCRIPTION
    Takes the single installer from -IncomingDirectory (the unsigned build artifact,
    or the SignPath-signed artifact after the signed-exe policy check), enforces the
    Authenticode contract for -SigningMode:
        signpath -> Get-AuthenticodeSignature must be Valid with a SignPath Foundation signer
        none     -> Get-AuthenticodeSignature must be NotSigned
    then writes a fresh -OutputDirectory/release-assets containing:
        <installer>.exe            byte-for-byte copy of the installer
        release-provenance.json    repository/commit/workflow/builder/installer/signing facts
        SHA256SUMS.txt             "sha256␠␠filename" lines for installer and provenance
    Hashes and signing facts are always computed from the final copied installer, so
    metadata can never describe a different file than the one shipped.

    Environment: the workflow passes the values below through job-level env
    (RELEASE_TAG, APP_VERSION, RELEASE_COMMIT, SIGNING_MODE, GITHUB_REPOSITORY,
    NODE_VERSION, NPM_VERSION, RUSTC_VERSION, CARGO_VERSION, EXPECTED_FILENAME,
    and the standard GITHUB_* / RUNNER_* variables). Each can also be given as a
    parameter. Run from the repository root.
#>
[CmdletBinding()]
param(
    [string]$IncomingDirectory = 'incoming',
    [string]$OutputDirectory = 'release-assets',
    [string]$RepoRoot = '',
    [string]$Tag = '',
    [string]$Version = '',
    [string]$Commit = '',
    [string]$SigningMode = '',
    [string]$Repository = '',
    [string]$ExpectedFilename = '',
    [string]$NodeVersion = '',
    [string]$NpmVersion = '',
    [string]$RustcVersion = '',
    [string]$CargoVersion = '',
    [string]$WorkflowPath = '.github/workflows/release.yml'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

function Resolve-Value {
    param([string]$Value, [string]$EnvName)
    if (-not [string]::IsNullOrWhiteSpace($Value)) { return $Value }
    return (Get-EnvString -Name $EnvName -AllowMissing)
}

if ([string]::IsNullOrWhiteSpace($RepoRoot)) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path

$Tag = Resolve-Value -Value $Tag -EnvName 'RELEASE_TAG'
$Version = Resolve-Value -Value $Version -EnvName 'APP_VERSION'
$Commit = Resolve-Value -Value $Commit -EnvName 'RELEASE_COMMIT'
$SigningMode = Resolve-Value -Value $SigningMode -EnvName 'SIGNING_MODE'
$Repository = Resolve-Value -Value $Repository -EnvName 'GITHUB_REPOSITORY'
$ExpectedFilename = Resolve-Value -Value $ExpectedFilename -EnvName 'EXPECTED_FILENAME'
$NodeVersion = Resolve-Value -Value $NodeVersion -EnvName 'NODE_VERSION'
$NpmVersion = Resolve-Value -Value $NpmVersion -EnvName 'NPM_VERSION'
$RustcVersion = Resolve-Value -Value $RustcVersion -EnvName 'RUSTC_VERSION'
$CargoVersion = Resolve-Value -Value $CargoVersion -EnvName 'CARGO_VERSION'

foreach ($pair in @(
        @('Tag (RELEASE_TAG)', $Tag),
        @('Version (APP_VERSION)', $Version),
        @('Commit (RELEASE_COMMIT)', $Commit),
        @('SigningMode (SIGNING_MODE)', $SigningMode),
        @('Repository (GITHUB_REPOSITORY)', $Repository),
        @('NodeVersion (NODE_VERSION)', $NodeVersion),
        @('NpmVersion (NPM_VERSION)', $NpmVersion),
        @('RustcVersion (RUSTC_VERSION)', $RustcVersion),
        @('CargoVersion (CARGO_VERSION)', $CargoVersion)
    )) {
    if ([string]::IsNullOrWhiteSpace($pair[1])) { Fail "Missing required value: $($pair[0])." }
}

if ($SigningMode -notin @('signpath', 'none')) { Fail "SIGNING_MODE must be 'signpath' or 'none' but is '$SigningMode'." }
if ($Commit -notmatch '^[0-9a-f]{40}$') { Fail "RELEASE_COMMIT '$Commit' is not a 40-character lowercase commit SHA." }
if ($Repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { Fail "GITHUB_REPOSITORY '$Repository' is not of the form owner/repo." }
if ($Tag -cne ('v' + $Version)) { Fail "RELEASE_TAG '$Tag' does not equal 'v' + APP_VERSION ('v$Version')." }

# Re-check the version declarations so provenance cannot describe a different build.
$versions = Get-ProjectVersions -RepoRoot $RepoRoot
foreach ($pair in @(
        @('app/package.json', $versions.PackageVersion),
        @('app/src-tauri/tauri.conf.json', $versions.TauriVersion),
        @('app/src-tauri/Cargo.toml', $versions.CargoVersion)
    )) {
    if ($pair[1] -cne $Version) { Fail "Version mismatch: $($pair[0]) has '$($pair[1])' but APP_VERSION is '$Version'." }
}

Write-Section 'Stage release assets'
Write-Info "Tag: $Tag; version: $Version; commit: $Commit"
Write-Info "Signing mode: $SigningMode; expected filename: $(if ($ExpectedFilename) { $ExpectedFilename } else { '(derived)' })"

# --- Workflow / builder facts ------------------------------------------------------
$runIdText = Get-EnvString -Name 'GITHUB_RUN_ID'
$runAttemptText = Get-EnvString -Name 'GITHUB_RUN_ATTEMPT'
$runNumberText = Get-EnvString -Name 'GITHUB_RUN_NUMBER'
foreach ($pair in @(@('GITHUB_RUN_ID', $runIdText), @('GITHUB_RUN_ATTEMPT', $runAttemptText), @('GITHUB_RUN_NUMBER', $runNumberText))) {
    if ($pair[1] -notmatch '^\d+$') { Fail "$($pair[0]) must be numeric but is '$($pair[1])'." }
}
$workflowName = Get-EnvString -Name 'GITHUB_WORKFLOW'
$eventName = Get-EnvString -Name 'GITHUB_EVENT_NAME'
$gitRef = Get-EnvString -Name 'GITHUB_REF'
$gitSha = Get-EnvString -Name 'GITHUB_SHA'
$serverUrl = Get-EnvString -Name 'GITHUB_SERVER_URL' -AllowMissing
if ([string]::IsNullOrWhiteSpace($serverUrl)) { $serverUrl = 'https://github.com' }
$serverUrl = $serverUrl.TrimEnd('/')

if ($eventName -notin @('push', 'workflow_dispatch')) { Fail "Unsupported GITHUB_EVENT_NAME '$eventName' in provenance." }
if ($gitSha -notmatch '^[0-9a-f]{40}$') { Fail "GITHUB_SHA '$gitSha' is not a 40-character lowercase commit SHA." }
if ($eventName -eq 'push' -or $gitRef -like 'refs/tags/*') {
    if ($gitRef -cne ('refs/tags/' + $Tag)) { Fail "Provenance consistency: ref '$gitRef' is a tag ref but not 'refs/tags/$Tag'." }
    if ($gitSha -cne $Commit) { Fail "Provenance consistency: GITHUB_SHA '$gitSha' does not equal RELEASE_COMMIT '$Commit' for tag '$Tag'." }
}

$runUrl = "$serverUrl/$Repository/actions/runs/$runIdText"
$builderOs = Get-EnvString -Name 'RUNNER_OS'
if ($builderOs -ne 'Windows') { Fail "This release pipeline is only defined for Windows runners (RUNNER_OS='$builderOs')." }
$runnerArch = Get-EnvString -Name 'RUNNER_ARCH' -AllowMissing
if ([string]::IsNullOrWhiteSpace($runnerArch)) { $runnerArch = 'unknown' }
$imageOs = Get-EnvString -Name 'ImageOS' -AllowMissing
$imageVersion = Get-EnvString -Name 'ImageVersion' -AllowMissing
$image = ($imageOs + ' ' + $imageVersion).Trim()
if ([string]::IsNullOrWhiteSpace($image)) { $image = 'unknown' }
$runnerName = Get-EnvString -Name 'RUNNER_NAME' -AllowMissing
$runnerEnvironment = Get-EnvString -Name 'RUNNER_ENVIRONMENT' -AllowMissing
$osVersion = [System.Environment]::OSVersion.VersionString

# --- Locate and policy-check the installer -----------------------------------------
if ([string]::IsNullOrWhiteSpace($IncomingDirectory)) { $IncomingDirectory = 'incoming' }
if (-not (Test-Path -LiteralPath $IncomingDirectory -PathType Container)) { Fail "Incoming directory not found: $IncomingDirectory" }
$incomingFull = (Resolve-Path -LiteralPath $IncomingDirectory).Path
$setupExes = @(Get-ChildItem -LiteralPath $incomingFull -Recurse -File | Where-Object { $_.Name -like '*-setup.exe' })
if ($setupExes.Count -eq 0) { Fail "No *-setup.exe installer found in '$incomingFull'." }
if ($setupExes.Count -gt 1) { Fail ("Expected exactly one *-setup.exe in '$incomingFull' but found $($setupExes.Count): " + (($setupExes | ForEach-Object { $_.FullName }) -join '; ')) }
$sourceInstaller = $setupExes[0]
$filename = $sourceInstaller.Name

$versionPattern = '^ResearchReader_' + [regex]::Escape($Version) + '_[A-Za-z0-9]+-setup\.exe$'
if ($filename -cnotmatch $versionPattern) { Fail "Installer filename '$filename' does not match '$versionPattern'." }
if (-not [string]::IsNullOrWhiteSpace($ExpectedFilename) -and ($filename -cne $ExpectedFilename)) {
    Fail "Installer filename '$filename' does not match the build job's installer_filename '$ExpectedFilename'."
}

$signingStatus = if ($SigningMode -eq 'signpath') { 'signed' } else { 'unsigned' }
$signingMethod = if ($SigningMode -eq 'signpath') { 'signpath' } else { 'none' }
$signature = Assert-SignaturePolicy -Path $sourceInstaller.FullName -ExpectedStatus $signingStatus
Write-Ok "Authenticode policy satisfied for signing_status=$signingStatus (Get-AuthenticodeSignature: $($signature.status))."

# --- Prepare clean output directory ------------------------------------------------
$outFull = [System.IO.Path]::GetFullPath($OutputDirectory)
$outTrimmed = $outFull.TrimEnd('\', '/')
$outLeaf = Split-Path -Leaf $outTrimmed
if ($outLeaf -ne 'release-assets') { Fail "OutputDirectory '$outFull' must end in a directory named 'release-assets' (safety guard for recursive cleanup)." }
if ($outTrimmed.Length -lt 8) { Fail "Refusing to use '$outFull' as the release-assets directory." }
if ($outTrimmed -ieq $RepoRoot.TrimEnd('\', '/')) { Fail 'Refusing to use the repository root as the release-assets directory.' }
$rootPath = [System.IO.Path]::GetPathRoot($outFull)
if ($null -ne $rootPath -and $outTrimmed -ieq $rootPath.TrimEnd('\', '/')) { Fail 'Refusing to use a filesystem root as the release-assets directory.' }
if (Test-Path -LiteralPath $outFull) {
    Remove-Item -LiteralPath $outFull -Recurse -Force
}
New-Item -ItemType Directory -Path $outFull -Force | Out-Null

$finalInstallerPath = Join-Path $outFull $filename
[System.IO.File]::Copy($sourceInstaller.FullName, $finalInstallerPath, $true)
$installerSha = Get-FileSha256 -Path $finalInstallerPath
$installerSize = (Get-Item -LiteralPath $finalInstallerPath).Length
if ($installerSha -cne (Get-FileSha256 -Path $sourceInstaller.FullName)) { Fail 'Copy verification failed: staged installer hash differs from the incoming installer.' }

$generatedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture)
$provenance = [ordered]@{
    schema_version = 1
    project        = 'ResearchReader'
    repository     = $Repository
    tag            = $Tag
    version        = $Version
    commit         = $Commit
    generated_at   = $generatedAt
    workflow       = [ordered]@{
        name       = $workflowName
        path       = $WorkflowPath
        run_id     = [long]$runIdText
        run_attempt = [long]$runAttemptText
        run_number = [long]$runNumberText
        run_url    = $runUrl
        event      = $eventName
        ref        = $gitRef
        sha        = $gitSha
    }
    builder        = [ordered]@{
        os          = $builderOs
        os_version  = $osVersion
        image       = $image
        runner      = $runnerName
        environment = $runnerEnvironment
        arch        = $runnerArch
        node        = $NodeVersion
        npm         = $NpmVersion
        rustc       = $RustcVersion
        cargo       = $CargoVersion
        tauri_action = 'tauri-apps/tauri-action@v1'
    }
    installer      = [ordered]@{
        filename   = $filename
        sha256     = $installerSha
        size_bytes = [long]$installerSize
    }
    signing_status = $signingStatus
    signing_method = $signingMethod
    signing        = [ordered]@{
        authenticode_status  = $signature.status
        signer_subject       = $signature.signer_subject
        signer_thumbprint    = $signature.signer_thumbprint
        signer_not_before    = $signature.signer_not_before
        signer_not_after     = $signature.signer_not_after
        timestamp_subject    = $signature.timestamp_subject
        timestamp_thumbprint = $signature.timestamp_thumbprint
        verified_at          = $generatedAt
        verification_command = 'Get-AuthenticodeSignature'
    }
}

$provenancePath = Join-Path $outFull 'release-provenance.json'
$provenanceJson = (($provenance | ConvertTo-Json -Depth 12) -replace "`r`n", "`n").TrimEnd() + "`n"
Write-Utf8TextNoBom -Path $provenancePath -Text $provenanceJson

# Re-read the file we just wrote: guarantees valid UTF-8 JSON and a hash over the bytes on disk.
$null = Read-JsonFile -Path $provenancePath
$provenanceSha = Get-FileSha256 -Path $provenancePath

$sumsPath = Join-Path $outFull 'SHA256SUMS.txt'
$sumsText = (@("$installerSha  $filename", "$provenanceSha  release-provenance.json") -join "`n") + "`n"
Write-Utf8TextNoBom -Path $sumsPath -Text $sumsText

$sumsSha = Get-FileSha256 -Path $sumsPath
$summaryLines = @(
    '### Release assets staged',
    '',
    "| File | Bytes | SHA-256 |",
    "| --- | --- | --- |",
    "| ``$filename`` | $installerSize | ``$installerSha`` |",
    "| ``release-provenance.json`` | $((Get-Item -LiteralPath $provenancePath).Length) | ``$provenanceSha`` |",
    "| ``SHA256SUMS.txt`` | $((Get-Item -LiteralPath $sumsPath).Length) | ``$sumsSha`` |",
    '',
    "- signing_status: ``$signingStatus`` ($signingMethod)",
    "- Authenticode: ``$($signature.status)``",
    ''
)
Add-GitHubStepSummary -Lines $summaryLines

Set-GitHubOutput -Name 'installer_filename' -Value $filename
Set-GitHubOutput -Name 'installer_sha256' -Value $installerSha
Set-GitHubOutput -Name 'provenance_sha256' -Value $provenanceSha
Set-GitHubOutput -Name 'signing_status' -Value $signingStatus

Write-Ok "Staged in ${outFull}:"
Write-Info "$filename ($installerSize bytes) sha256=$installerSha"
Write-Info "release-provenance.json sha256=$provenanceSha"
Write-Info "SHA256SUMS.txt sha256=$sumsSha"
Write-Info "signing_status=$signingStatus; signing_method=$signingMethod"
