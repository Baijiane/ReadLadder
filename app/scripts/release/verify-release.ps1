#requires -Version 5.1
<#
.SYNOPSIS
    Verify the assets attached to a ResearchReader draft release before publication.

.DESCRIPTION
    Checks, from the actual release assets (downloaded from the draft via the REST
    API, or read from -AssetsDirectory for offline tests):
      * release state - must be a DRAFT unless -AllowPublished/ALLOW_PUBLISHED=true
        (used by publish=true retries, and by publish verification of an already
        published release);
      * the asset set is exactly one ResearchReader_<version>_<arch>-setup.exe,
        SHA256SUMS.txt and release-provenance.json;
      * SHA256SUMS.txt is plain UTF-8 (no BOM), well-formed and its hashes match
        the actual installer and provenance files;
      * release-provenance.json is consistent with this repository, tag, version,
        commit and workflow checkout, and describes the Authenticode evidence
        actually present on the installer:
            signing_status=signed   -> Get-AuthenticodeSignature Status is Valid,
                                       signer subject matches SignPath Foundation,
                                       and subject/thumbprint equal provenance;
            signing_status=unsigned -> Status is NotSigned, signing_method=none;
        anything else fails;
      * the installer PE version resources carry the release version;
      * with -CheckWorkflowRun: the GitHub Actions run recorded in provenance exists
        and its path/head_sha/event/run URL match.

    Exits non-zero on the first failed check. Emits installer_filename,
    installer_sha256 and signing_status as step outputs.
#>
[CmdletBinding()]
param(
    [string]$Repository = '',
    [string]$Tag = '',
    [long]$ReleaseId = 0,
    [string]$AssetsDirectory = '',
    [string]$DownloadDirectory = '',
    [string]$RepoRoot = '',
    [string]$ExpectedWorkflowPath = '.github/workflows/release.yml',
    [switch]$AllowPublished,
    [switch]$CheckWorkflowRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

function Save-ReleaseAsset {
    <#
    .SYNOPSIS
        Download a draft-release asset via its REST asset URL. (`gh release download`
        does not reliably see draft releases; the REST asset endpoint does.)
    #>
    param(
        [Parameter(Mandatory = $true)]$Asset,
        [Parameter(Mandatory = $true)][string]$DestinationPath
    )
    $url = [string]$Asset.url
    if ([string]::IsNullOrWhiteSpace($url)) { Fail "Release asset '$($Asset.name)' has no API URL to download from." }
    $token = Get-GitHubToken
    $headers = @{
        Authorization          = "Bearer $token"
        Accept                 = 'application/octet-stream'
        'X-GitHub-Api-Version' = '2022-11-28'
    }
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            Invoke-WebRequest -Uri $url -Headers $headers -OutFile $DestinationPath -UseBasicParsing -ErrorAction Stop
            return
        } catch {
            if ($attempt -ge 3) { Fail "Failed to download release asset '$($Asset.name)' from ${url}: $($_.Exception.Message)" }
            Write-Info "Download attempt $attempt for '$($Asset.name)' failed; retrying..."
            Start-Sleep -Seconds (2 * $attempt)
        }
    }
}

function Get-AssetNameList {
    param($Assets)
    return @($Assets | Where-Object { $null -ne $_ } | ForEach-Object { [string]$_.name })
}

function Assert-RequiredAssetNames {
    param($Assets, [string[]]$Names, [string]$Where)
    $present = @(Get-AssetNameList -Assets $Assets)
    foreach ($name in $Names) {
        $hits = @($present | Where-Object { $_ -ceq $name })
        if ($hits.Count -ne 1) { Fail "$Where must contain exactly one asset named '$name' (found $($hits.Count)). Present: $($present -join ', ')" }
    }
}

# --- Resolve inputs -----------------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($RepoRoot)) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
if ([string]::IsNullOrWhiteSpace($Repository)) { $Repository = Get-EnvString -Name 'GITHUB_REPOSITORY' }
if ([string]::IsNullOrWhiteSpace($Tag)) { $Tag = Get-EnvString -Name 'RELEASE_TAG' }
if ($ReleaseId -le 0) {
    $idText = Get-EnvString -Name 'RELEASE_ID' -AllowMissing
    if ($idText -match '^\d+$') { $ReleaseId = [long]$idText }
}
$allowPublishedFlag = $AllowPublished.IsPresent -or ((Get-EnvString -Name 'ALLOW_PUBLISHED' -AllowMissing) -eq 'true')
$checkWorkflowRunFlag = $CheckWorkflowRun.IsPresent -or ((Get-EnvString -Name 'CHECK_WORKFLOW_RUN' -AllowMissing) -eq 'true')
$localMode = -not [string]::IsNullOrWhiteSpace($AssetsDirectory)

Write-Section 'Verify release assets'
if ($Repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { Fail "Repository '$Repository' is not of the form owner/repo." }
if ($Tag -notmatch '^v(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$') { Fail "Tag '$Tag' is not a release tag of the form v<semver>." }
$tagVersion = [string]$Matches['version']
Write-Info "Repository: $Repository; tag: $Tag; version: $tagVersion; release id: $(if ($ReleaseId -gt 0) { $ReleaseId } else { '(by tag)' })"
if ($localMode) { Write-Info "Offline asset-directory mode: $AssetsDirectory (no GitHub API access)." }

# --- Version declarations and checkout ----------------------------------------------
$versions = Get-ProjectVersions -RepoRoot $RepoRoot
foreach ($pair in @(
        @('app/package.json', $versions.PackageVersion),
        @('app/src-tauri/tauri.conf.json', $versions.TauriVersion),
        @('app/src-tauri/Cargo.toml', $versions.CargoVersion)
    )) {
    if ($pair[1] -cne $tagVersion) { Fail "Version mismatch: $($pair[0]) has '$($pair[1])' but tag '$Tag' implies '$tagVersion'." }
}
if ($versions.ProductName -cne 'ResearchReader') { Fail "app/src-tauri/tauri.conf.json productName is '$($versions.ProductName)', expected 'ResearchReader'." }

$headResult = Invoke-Git -RepoRoot $RepoRoot -GitArgs @('rev-parse', 'HEAD')
if ($headResult.ExitCode -ne 0) { Fail "git rev-parse HEAD failed: $($headResult.Text)" }
$headCommit = $headResult.Text.Trim()
$tagResult = Invoke-Git -RepoRoot $RepoRoot -GitArgs @('rev-parse', ('refs/tags/' + $Tag + '^{commit}'))
if ($tagResult.ExitCode -ne 0) { Fail "Tag '$Tag' does not exist in this checkout: $($tagResult.Text)" }
$expectedCommit = $tagResult.Text.Trim()
if ($headCommit -cne $expectedCommit) { Fail "Checkout HEAD ($headCommit) is not at tag '$Tag' ($expectedCommit)." }
Write-Ok "Checkout is at tag '$Tag' ($expectedCommit); all three version declarations equal $tagVersion."

# --- Locate release / download assets ----------------------------------------------
$release = $null
$assetsPath = ''
if ($localMode) {
    if (-not (Test-Path -LiteralPath $AssetsDirectory -PathType Container)) { Fail "Assets directory not found: $AssetsDirectory" }
    $assetsPath = (Resolve-Path -LiteralPath $AssetsDirectory).Path
    if ($ReleaseId -gt 0) {
        $release = Get-GitHubReleaseById -Repository $Repository -ReleaseId $ReleaseId
    }
} else {
    if ($ReleaseId -gt 0) {
        $release = Get-GitHubReleaseById -Repository $Repository -ReleaseId $ReleaseId
    } else {
        $release = Find-ReleaseByTag -Repository $Repository -Tag $Tag -AllowPublished:$allowPublishedFlag
    }
}

if ($null -ne $release) {
    if ($release.tag_name -cne $Tag) { Fail "Release $($release.id) is for tag '$($release.tag_name)' but expected '$Tag'." }
    $isDraft = ($release.draft -eq $true)
    if (-not $isDraft -and -not $allowPublishedFlag) {
        Fail "Release $($release.id) for '$Tag' is not a draft (it may already be published). Build-mode verification refuses published releases; bump the version/tag or use the publish=true flow."
    }
    if ($isDraft) { Write-Ok "Release id $($release.id) is a DRAFT." } else { Write-Info "Release id $($release.id) is already published (allowed for publish-only retries)." }
}

$assetList = @()
if ($localMode) {
    $entries = @(Get-ChildItem -LiteralPath $assetsPath -Force)
    $dirs = @($entries | Where-Object { $_.PSIsContainer })
    if ($dirs.Count -gt 0) { Fail "Assets directory '$assetsPath' must contain only files (found directories: $($dirs.Name -join ', '))." }
    $assetList = @($entries | ForEach-Object { [pscustomobject]@{ name = $_.Name; size = [long]$_.Length; digest = $null; url = ''; id = 0 } })
    Assert-RequiredAssetNames -Assets $assetList -Names @('SHA256SUMS.txt', 'release-provenance.json') -Where "Assets directory '$assetsPath'"
} else {
    if ([string]::IsNullOrWhiteSpace($DownloadDirectory)) { $DownloadDirectory = Get-EnvString -Name 'VERIFY_DOWNLOAD_DIR' -AllowMissing }
    if ([string]::IsNullOrWhiteSpace($DownloadDirectory)) { $DownloadDirectory = Join-Path ([System.IO.Path]::GetTempPath()) 'researchreader-release-verify' }
    $downloadFull = [System.IO.Path]::GetFullPath($DownloadDirectory)
    $downloadTrimmed = $downloadFull.TrimEnd('\', '/')
    $downloadLeaf = Split-Path -Leaf $downloadTrimmed
    if ($downloadLeaf -ne 'release-verify') { Fail "Download directory '$downloadFull' must end with a directory named 'release-verify' (safety guard for recursive cleanup)." }
    if ($downloadTrimmed.Length -lt 8) { Fail "Refusing to use '$downloadFull' as the download directory." }
    if ($downloadTrimmed -ieq $RepoRoot.TrimEnd('\', '/')) { Fail 'Refusing to use the repository root as the download directory.' }
    if (Test-Path -LiteralPath $downloadFull) { Remove-Item -LiteralPath $downloadFull -Recurse -Force }
    New-Item -ItemType Directory -Path $downloadFull -Force | Out-Null
    $assetsPath = $downloadFull

    $releaseAssetList = @($release.assets | Where-Object { $null -ne $_ })
    Assert-RequiredAssetNames -Assets $releaseAssetList -Names @('SHA256SUMS.txt', 'release-provenance.json') -Where "Draft release $($release.id)"
    foreach ($metaName in @('SHA256SUMS.txt', 'release-provenance.json')) {
        $metaAsset = @($releaseAssetList | Where-Object { [string]$_.name -ceq $metaName })[0]
        Save-ReleaseAsset -Asset $metaAsset -DestinationPath (Join-Path $assetsPath $metaName)
    }
    $assetList = $releaseAssetList
    Write-Ok 'Downloaded SHA256SUMS.txt and release-provenance.json from the draft.'
}

$sumsPath = Join-Path $assetsPath 'SHA256SUMS.txt'
$provPath = Join-Path $assetsPath 'release-provenance.json'

# --- Provenance: identity and workflow -------------------------------------------------
$prov = Read-JsonFile -Path $provPath
$provCtx = 'release-provenance.json'
$schemaVersion = Get-RequiredInt -Root $prov -Path 'schema_version' -Context $provCtx
if ($schemaVersion -ne 1) { Fail "Unsupported release-provenance.json schema_version '$schemaVersion' (expected 1)." }
if ((Get-RequiredString -Root $prov -Path 'project' -Context $provCtx) -cne 'ResearchReader') { Fail "release-provenance.json project is not 'ResearchReader'." }
if ((Get-RequiredString -Root $prov -Path 'repository' -Context $provCtx) -ine $Repository) { Fail "release-provenance.json repository '$(Get-RequiredString -Root $prov -Path 'repository' -Context $provCtx)' does not match '$Repository'." }
if ((Get-RequiredString -Root $prov -Path 'tag' -Context $provCtx) -cne $Tag) { Fail "release-provenance.json tag does not match '$Tag'." }
if ((Get-RequiredString -Root $prov -Path 'version' -Context $provCtx) -cne $tagVersion) { Fail "release-provenance.json version does not match tag version '$tagVersion'." }
$provCommit = Get-RequiredString -Root $prov -Path 'commit' -Context $provCtx
if ($provCommit -cne $expectedCommit) { Fail "release-provenance.json commit '$provCommit' does not match the checked-out tag commit '$expectedCommit'." }

$generatedAtText = Get-RequiredString -Root $prov -Path 'generated_at' -Context $provCtx
if ($generatedAtText -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$') { Fail "release-provenance.json generated_at '$generatedAtText' is not an ISO-8601 UTC timestamp (yyyy-MM-ddTHH:mm:ssZ)." }
try {
    $generatedAt = [DateTime]::ParseExact($generatedAtText, 'yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture, ([System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal))
} catch {
    Fail "release-provenance.json generated_at '$generatedAtText' could not be parsed: $($_.Exception.Message)"
}
if ($generatedAt -gt [DateTime]::UtcNow.AddHours(24)) { Fail "release-provenance.json generated_at '$generatedAtText' is more than 24 hours in the future." }
Write-Ok "Provenance identity: repository=$Repository tag=$Tag version=$tagVersion commit=$expectedCommit generated_at=$generatedAtText."

$wfPath = Get-RequiredString -Root $prov -Path 'workflow.path' -Context $provCtx
if ($wfPath -cne $ExpectedWorkflowPath) { Fail "release-provenance.json workflow.path '$wfPath' does not match the expected workflow '$ExpectedWorkflowPath'." }
$null = Get-RequiredString -Root $prov -Path 'workflow.name' -Context $provCtx
$wfRunId = Get-RequiredInt -Root $prov -Path 'workflow.run_id' -Context $provCtx
$wfAttempt = Get-RequiredInt -Root $prov -Path 'workflow.run_attempt' -Context $provCtx
$wfNumber = Get-RequiredInt -Root $prov -Path 'workflow.run_number' -Context $provCtx
if ($wfRunId -le 0 -or $wfAttempt -le 0 -or $wfNumber -le 0) { Fail 'release-provenance.json workflow.run_id/run_attempt/run_number must be positive integers.' }
$wfRunUrl = Get-RequiredString -Root $prov -Path 'workflow.run_url' -Context $provCtx
$serverUrl = Get-EnvString -Name 'GITHUB_SERVER_URL' -AllowMissing
if ([string]::IsNullOrWhiteSpace($serverUrl)) { $serverUrl = 'https://github.com' }
$serverUrl = $serverUrl.TrimEnd('/')
$expectedRunUrl = "$serverUrl/$Repository/actions/runs/$wfRunId"
if ($wfRunUrl -ine $expectedRunUrl) { Fail "release-provenance.json workflow.run_url '$wfRunUrl' does not match the expected run URL '$expectedRunUrl'." }
$wfEvent = Get-RequiredString -Root $prov -Path 'workflow.event' -Context $provCtx
if ($wfEvent -notin @('push', 'workflow_dispatch')) { Fail "release-provenance.json workflow.event '$wfEvent' is not push or workflow_dispatch." }
$wfRef = Get-RequiredString -Root $prov -Path 'workflow.ref' -Context $provCtx
$wfSha = Get-RequiredString -Root $prov -Path 'workflow.sha' -Context $provCtx
if ($wfSha -notmatch '^[0-9a-f]{40}$') { Fail "release-provenance.json workflow.sha '$wfSha' is not a 40-character lowercase commit SHA." }
if ($wfEvent -eq 'push' -and $wfRef -cne ('refs/tags/' + $Tag)) { Fail "release-provenance.json records a tag-push run (event=push) but workflow.ref '$wfRef' is not 'refs/tags/$Tag'." }
if ($wfRef -like 'refs/tags/*') {
    if ($wfRef -cne ('refs/tags/' + $Tag)) { Fail "release-provenance.json workflow.ref '$wfRef' is a tag ref but not 'refs/tags/$Tag'." }
    if ($wfSha -cne $expectedCommit) { Fail "release-provenance.json workflow.sha '$wfSha' does not equal the tag commit '$expectedCommit' for a tag-ref run." }
}
Write-Ok "Provenance workflow: run $wfRunId attempt $wfAttempt number $wfNumber event=$wfEvent ref=$wfRef."

# --- Provenance: builder --------------------------------------------------------------
$builderOs = Get-RequiredString -Root $prov -Path 'builder.os' -Context $provCtx
if ($builderOs -ine 'Windows') { Fail "release-provenance.json builder.os is '$builderOs'; this pipeline only builds on Windows runners." }
$null = Get-RequiredString -Root $prov -Path 'builder.os_version' -Context $provCtx
$null = Get-RequiredString -Root $prov -Path 'builder.image' -Context $provCtx
$null = Get-RequiredString -Root $prov -Path 'builder.environment' -Context $provCtx
$builderArch = Get-RequiredString -Root $prov -Path 'builder.arch' -Context $provCtx
if ($builderArch -eq 'unknown') { Fail 'release-provenance.json builder.arch is unknown; the runner did not report RUNNER_ARCH.' }
foreach ($toolPath in @('builder.node', 'builder.npm', 'builder.rustc', 'builder.cargo', 'builder.tauri_action')) {
    $null = Get-RequiredString -Root $prov -Path $toolPath -Context $provCtx
}
Write-Ok "Provenance builder: $builderOs $builderArch; image=$(Get-RequiredString -Root $prov -Path 'builder.image' -Context $provCtx); node=$(Get-RequiredString -Root $prov -Path 'builder.node' -Context $provCtx); rustc=$(Get-RequiredString -Root $prov -Path 'builder.rustc' -Context $provCtx); tauri-action=$(Get-RequiredString -Root $prov -Path 'builder.tauri_action' -Context $provCtx)."

# --- Installer identity and exact asset set -------------------------------------------
$installerName = Get-RequiredString -Root $prov -Path 'installer.filename' -Context $provCtx
$installerSha = Get-RequiredString -Root $prov -Path 'installer.sha256' -Context $provCtx
$installerSize = Get-RequiredInt -Root $prov -Path 'installer.size_bytes' -Context $provCtx
if ($installerSha -notmatch '^[0-9a-f]{64}$') { Fail "release-provenance.json installer.sha256 '$installerSha' is not 64 lowercase hex characters." }
if ($installerName -match '[\\/]') { Fail "release-provenance.json installer.filename '$installerName' must be a bare file name." }

$installerAssets = @($assetList | Where-Object { [string]$_.name -like '*-setup.exe' })
if ($installerAssets.Count -ne 1) {
    Fail "Expected exactly one *-setup.exe asset but found $($installerAssets.Count): $((Get-AssetNameList -Assets $assetList) -join ', ')"
}
$filename = [string]$installerAssets[0].name
if ($filename -cne $installerName) { Fail "Installer asset '$filename' does not match release-provenance.json installer.filename '$installerName'." }
$filePattern = '^ResearchReader_' + [regex]::Escape($tagVersion) + '_[A-Za-z0-9]+-setup\.exe$'
if ($filename -cnotmatch $filePattern) { Fail "Installer asset name '$filename' does not match '$filePattern'." }

$allNames = @(Get-AssetNameList -Assets $assetList)
$expectedNames = @($filename, 'SHA256SUMS.txt', 'release-provenance.json')
$sortedActual = (@($allNames | Sort-Object)) -join '|'
$sortedExpected = (@($expectedNames | Sort-Object)) -join '|'
if ($allNames.Count -ne 3 -or $sortedActual -cne $sortedExpected) {
    Fail ("Release assets must be exactly the 3 files [$($expectedNames -join ', ')] but found $($allNames.Count): [$($allNames -join ', ')].")
}
Write-Ok "Exact asset set present: $($expectedNames -join ', ')."

$installerPath = Join-Path $assetsPath $filename
if (-not $localMode) {
    if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
        Save-ReleaseAsset -Asset $installerAssets[0] -DestinationPath $installerPath
    }
}
foreach ($entry in $assetList) {
    $entryPath = Join-Path $assetsPath ([string]$entry.name)
    if (-not (Test-Path -LiteralPath $entryPath -PathType Leaf)) { Fail "Asset '$($entry.name)' is missing from '$assetsPath'." }
    $actualSize = (Get-Item -LiteralPath $entryPath).Length
    if ([long]$entry.size -ne $actualSize) { Fail "Asset '$($entry.name)': release metadata reports $($entry.size) bytes but the downloaded file is $actualSize bytes." }
}

$actualInstallerSha = Get-FileSha256 -Path $installerPath
$actualInstallerSize = (Get-Item -LiteralPath $installerPath).Length
if ($actualInstallerSha -cne $installerSha) { Fail "Installer SHA-256 mismatch: release-provenance.json says $installerSha but the actual file hashes to $actualInstallerSha." }
if ($actualInstallerSize -ne $installerSize) { Fail "Installer size mismatch: release-provenance.json says $installerSize bytes but the actual file is $actualInstallerSize bytes." }
Write-Ok "Installer '$filename' size=$actualInstallerSize bytes; SHA-256 matches provenance ($actualInstallerSha)."

# --- SHA256SUMS.txt ------------------------------------------------------------------
$sumsText = Read-Utf8Text -Path $sumsPath
if ($sumsText.Length -gt 0 -and [int]$sumsText[0] -eq 0xFEFF) { Fail 'SHA256SUMS.txt starts with a UTF-8 BOM; it must be UTF-8 without BOM.' }
$sumEntries = @()
foreach ($rawLine in @($sumsText -split "`n")) {
    $line = $rawLine.TrimEnd("`r")
    if ($line -eq '') { continue }
    $match = [regex]::Match($line, '^([0-9a-f]{64})  (.+)$')
    if (-not $match.Success) { Fail "SHA256SUMS.txt has a malformed line: '$line'. Expected '<64 lowercase hex>  <filename>' (two spaces)." }
    $sumEntries += [pscustomobject]@{ Hash = $match.Groups[1].Value; Name = $match.Groups[2].Value }
}
if ($sumEntries.Count -ne 2) { Fail "SHA256SUMS.txt must contain exactly 2 entries (installer and release-provenance.json); found $($sumEntries.Count)." }
$installerSum = @($sumEntries | Where-Object { $_.Name -ceq $filename })
$provSum = @($sumEntries | Where-Object { $_.Name -ceq 'release-provenance.json' })
if ($installerSum.Count -ne 1 -or $provSum.Count -ne 1) {
    Fail "SHA256SUMS.txt must list '$filename' and 'release-provenance.json' exactly once each; found: $(($sumEntries | ForEach-Object { $_.Name }) -join ', ')"
}
$actualProvSha = Get-FileSha256 -Path $provPath
if ($installerSum[0].Hash -cne $actualInstallerSha) { Fail "SHA256SUMS.txt hash for '$filename' ($($installerSum[0].Hash)) does not match the actual file ($actualInstallerSha)." }
if ($provSum[0].Hash -cne $actualProvSha) { Fail "SHA256SUMS.txt hash for 'release-provenance.json' ($($provSum[0].Hash)) does not match the actual file ($actualProvSha)." }
Write-Ok "SHA256SUMS.txt matches the actual installer and release-provenance.json (provenance sha256=$actualProvSha)."

# --- Signing evidence ----------------------------------------------------------------
$signingStatus = Get-RequiredString -Root $prov -Path 'signing_status' -Context $provCtx
$signingMethod = Get-RequiredString -Root $prov -Path 'signing_method' -Context $provCtx
$authStatus = Get-RequiredString -Root $prov -Path 'signing.authenticode_status' -Context $provCtx
$signerSubject = Get-RequiredValue -Root $prov -Path 'signing.signer_subject' -Context $provCtx
$signerThumbprint = Get-RequiredValue -Root $prov -Path 'signing.signer_thumbprint' -Context $provCtx
$actualSignature = Get-AuthenticodeRecord -Path $installerPath
if ($signingStatus -ceq 'signed') {
    if ($signingMethod -cne 'signpath') { Fail "release-provenance.json claims signed but signing_method is '$signingMethod' (expected 'signpath')." }
    if ($authStatus -cne 'Valid') { Fail "release-provenance.json claims signed but signing.authenticode_status is '$authStatus' (expected 'Valid')." }
    if ($actualSignature.status -ne 'Valid') { Fail "release-provenance.json claims signing_status=signed but Get-AuthenticodeSignature reports '$($actualSignature.status)' ($($actualSignature.status_message)) on the actual installer." }
    if ([string]::IsNullOrWhiteSpace($actualSignature.signer_subject) -or ($actualSignature.signer_subject -notmatch 'SignPath Foundation')) {
        Fail "Authenticode signature is valid but the signer subject '$($actualSignature.signer_subject)' does not match the expected SignPath Foundation identity."
    }
    if (-not ($signerSubject -is [string]) -or ($signerSubject -cne $actualSignature.signer_subject)) { Fail "Provenance signing.signer_subject '$signerSubject' does not match the actual signer '$($actualSignature.signer_subject)'." }
    if (-not ($signerThumbprint -is [string]) -or ($signerThumbprint -cne $actualSignature.signer_thumbprint)) { Fail "Provenance signing.signer_thumbprint '$signerThumbprint' does not match the actual signer thumbprint '$($actualSignature.signer_thumbprint)'." }
    Write-Ok "Signed evidence OK: Get-AuthenticodeSignature=Valid, SignPath Foundation signer, provenance matches."
} elseif ($signingStatus -ceq 'unsigned') {
    if ($signingMethod -cne 'none') { Fail "release-provenance.json claims unsigned but signing_method is '$signingMethod' (expected 'none')." }
    if ($authStatus -cne 'NotSigned') { Fail "release-provenance.json claims unsigned but signing.authenticode_status is '$authStatus' (expected 'NotSigned')." }
    if ($actualSignature.status -ne 'NotSigned') { Fail "release-provenance.json claims signing_status=unsigned but Get-AuthenticodeSignature reports '$($actualSignature.status)' ($($actualSignature.status_message)) on the actual installer." }
    if ($null -ne $signerSubject -or $null -ne $signerThumbprint) { Fail 'release-provenance.json claims signing_status=unsigned but records signer fields; inconsistent provenance.' }
    Write-Ok 'Unsigned evidence OK: Get-AuthenticodeSignature=NotSigned and provenance says signing_status=unsigned, signing_method=none.'
} else {
    Fail "release-provenance.json signing_status must be 'signed' or 'unsigned' but is '$signingStatus'."
}

# --- PE version resources -------------------------------------------------------------
$versionInfo = (Get-Item -LiteralPath $installerPath).VersionInfo
$productVersion = ([string]$versionInfo.ProductVersion).Trim()
$fileVersion = ([string]$versionInfo.FileVersion).Trim()
$productName = ([string]$versionInfo.ProductName).Trim()
if ($productVersion -cne $tagVersion) { Fail "Installer ProductVersion '$productVersion' does not match tag version '$tagVersion'." }
if ($fileVersion -notmatch ('^' + [regex]::Escape($tagVersion) + '(\.0)?$')) { Fail "Installer FileVersion '$fileVersion' does not match tag version '$tagVersion'." }
if ($productName -cne 'ResearchReader') { Fail "Installer ProductName '$productName' is not 'ResearchReader'." }
Write-Ok "PE version resources: ProductName=$productName ProductVersion=$productVersion FileVersion=$fileVersion."

# --- Optional: confirm the recorded workflow run exists ------------------------------
if ($checkWorkflowRunFlag) {
    Write-Info "Checking that workflow run $wfRunId exists and matches provenance..."
    $runResult = Invoke-Native -FilePath 'gh' -Arguments @('api', "repos/$Repository/actions/runs/$wfRunId")
    if ($runResult.ExitCode -ne 0) { Fail "Could not read workflow run $wfRunId (gh exit $($runResult.ExitCode)): $($runResult.Text)" }
    try { $run = $runResult.Text | ConvertFrom-Json } catch { Fail "gh returned invalid JSON for workflow run ${wfRunId}: $($_.Exception.Message)" }
    $runCtx = "workflow run $wfRunId"
    $runPathValue = [string](Get-JsonProp -Object $run -Name 'path' -Context $runCtx)
    $runIdValue = [long](Get-JsonProp -Object $run -Name 'id' -Context $runCtx)
    $runHeadSha = [string](Get-JsonProp -Object $run -Name 'head_sha' -Context $runCtx)
    $runEvent = [string](Get-JsonProp -Object $run -Name 'event' -Context $runCtx)
    $runHtmlUrl = [string](Get-JsonProp -Object $run -Name 'html_url' -Context $runCtx)
    $runNumberValue = [long](Get-JsonProp -Object $run -Name 'run_number' -Context $runCtx)
    $runAttemptValue = [long](Get-JsonProp -Object $run -Name 'run_attempt' -Context $runCtx)
    if ($runPathValue -cne $wfPath) { Fail "Workflow run $wfRunId used path '$runPathValue' but provenance says '$wfPath'." }
    if ($runIdValue -ne $wfRunId) { Fail "Workflow run id mismatch: API returned $runIdValue, provenance says $wfRunId." }
    if ($runHeadSha -cne $wfSha) { Fail "Workflow run $wfRunId head_sha '$runHeadSha' does not match provenance workflow.sha '$wfSha'." }
    if ($runEvent -cne $wfEvent) { Fail "Workflow run $wfRunId event '$runEvent' does not match provenance workflow.event '$wfEvent'." }
    if ($runHtmlUrl -ine $wfRunUrl) { Fail "Workflow run $wfRunId URL '$runHtmlUrl' does not match provenance workflow.run_url '$wfRunUrl'." }
    if ($runNumberValue -ne $wfNumber) { Fail "Workflow run $wfRunId run_number $runNumberValue does not match provenance workflow.run_number $wfNumber." }
    if ($runAttemptValue -lt $wfAttempt) { Fail "Workflow run $wfRunId run_attempt $runAttemptValue is older than provenance workflow.run_attempt $wfAttempt." }
    Write-Ok "Workflow run $wfRunId exists and matches provenance ($runHtmlUrl, attempt $runAttemptValue)."
}

# --- Outputs and summary ---------------------------------------------------------------
Set-GitHubOutput -Name 'installer_filename' -Value $filename
Set-GitHubOutput -Name 'installer_sha256' -Value $actualInstallerSha
Set-GitHubOutput -Name 'signing_status' -Value $signingStatus
if ($null -ne $release) { Set-GitHubOutput -Name 'release_id' -Value ([string]$release.id) }

$signingLine = if ($signingStatus -eq 'signed') { 'signed (Authenticode Valid, SignPath Foundation)' } else { 'unsigned (Authenticode NotSigned) - clearly marked, not a signature' }
Add-GitHubStepSummary -Lines @(
    '### Release verification: PASSED',
    '',
    '| Check | Result |',
    '| --- | --- |',
    "| Repository / tag / version | ``$Repository`` / ``$Tag`` / ``$tagVersion`` |",
    "| Commit | ``$expectedCommit`` |",
    "| Release state | $(if ($null -eq $release) { 'offline asset-directory check' } elseif ($isDraft) { 'draft' } else { 'published (publish-only retry)' }) |",
    "| Installer | ``$filename`` ($actualInstallerSize bytes) |",
    "| Installer SHA-256 | ``$actualInstallerSha`` |",
    "| SHA256SUMS.txt | matches installer + release-provenance.json |",
    "| Signing evidence | $signingLine |",
    "| PE version | ProductVersion $productVersion / FileVersion $fileVersion |",
    "| Workflow run | $wfRunUrl (run id $wfRunId, attempt $wfAttempt) |",
    ''
)

Write-Host ''
Write-Ok "Release verification PASSED for $Tag ($signingStatus installer, sha256 $actualInstallerSha)."
