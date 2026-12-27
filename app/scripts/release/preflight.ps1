#requires -Version 5.1
<#
.SYNOPSIS
    Validate a ResearchReader release request before anything is built or published.

.DESCRIPTION
    Reads RELEASE_TAG, PUBLISH_ONLY, the GitHub event context and the SignPath
    settings from the environment. Verifies that:
      * the tag has the form v<semver> and matches app/package.json,
        app/src-tauri/tauri.conf.json and the [package] version in Cargo.toml;
      * the checkout is at the tag commit;
      * the release state is safe for the requested mode
        (build mode: no published release for the tag, an existing draft is resumed;
         publish-only mode: a draft or already-published release exists);
      * the SignPath configuration is all-or-nothing (signpath vs none).
    Writes step outputs: tag, version, commit, signing_mode, publish_only, release_id.
    Performs no mutations.

.PARAMETER RepoRoot
    Repository root. Defaults to three levels above this script (app/scripts/release -> root).

.PARAMETER ReleasesJsonFile
    Offline-test seam: a JSON array of GitHub release objects to use instead of calling
    the GitHub API. Never set by the workflow.
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = '',
    [string]$ReleasesJsonFile = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

if ([string]::IsNullOrWhiteSpace($RepoRoot)) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path

Write-Section 'Preflight: release request'

$repository = Get-EnvString -Name 'GITHUB_REPOSITORY'
if ($repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { Fail "GITHUB_REPOSITORY '$repository' is not of the form owner/repo." }
$eventName = Get-EnvString -Name 'GITHUB_EVENT_NAME'
if ($eventName -notin @('push', 'workflow_dispatch')) { Fail "Unsupported event '$eventName': this workflow only accepts push and workflow_dispatch." }
$tag = Get-EnvString -Name 'RELEASE_TAG'
$publishOnly = ((Get-EnvString -Name 'PUBLISH_ONLY' -AllowMissing) -eq 'true')

if ($eventName -eq 'push' -and $publishOnly) { Fail 'Refusing to publish from a tag push. Publishing requires workflow_dispatch with publish=true.' }

if ($tag -notmatch '^v(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$') {
    Fail "Tag '$tag' is not a release tag of the form v<major>.<minor>.<patch> (optional -prerelease suffix)."
}
$version = $Matches['version']
Write-Info "Repository: $repository"
Write-Info "Tag: $tag (version $version)"
Write-Info "Event: $eventName; publish-only: $publishOnly"

# --- Version consistency -----------------------------------------------------------
$versions = Get-ProjectVersions -RepoRoot $RepoRoot
Write-Info "Versions: package.json=$($versions.PackageVersion)  tauri.conf.json=$($versions.TauriVersion)  Cargo.toml=$($versions.CargoVersion)"
if ($versions.PackageVersion -cne $version) { Fail "app/package.json version '$($versions.PackageVersion)' does not match tag version '$version'. Bump all three version declarations before tagging." }
if ($versions.TauriVersion -cne $version) { Fail "app/src-tauri/tauri.conf.json version '$($versions.TauriVersion)' does not match tag version '$version'." }
if ($versions.CargoVersion -cne $version) { Fail "app/src-tauri/Cargo.toml [package] version '$($versions.CargoVersion)' does not match tag version '$version'." }
if ($versions.ProductName -cne 'ResearchReader') { Fail "app/src-tauri/tauri.conf.json productName is '$($versions.ProductName)' but the release scripts expect 'ResearchReader'." }
if ($versions.Identifier -cne 'com.researchreader.app') { Fail "app/src-tauri/tauri.conf.json identifier is '$($versions.Identifier)' but the release scripts expect 'com.researchreader.app'." }
Write-Ok "All three version declarations equal $version and the product identity is ResearchReader."

# --- Git state ---------------------------------------------------------------------
$headResult = Invoke-Git -RepoRoot $RepoRoot -GitArgs @('rev-parse', 'HEAD')
if ($headResult.ExitCode -ne 0) { Fail "git rev-parse HEAD failed: $($headResult.Text)" }
$commit = $headResult.Text.Trim()
$tagCommitRef = 'refs/tags/' + $tag + '^{commit}'
$tagResult = Invoke-Git -RepoRoot $RepoRoot -GitArgs @('rev-parse', $tagCommitRef)
if ($tagResult.ExitCode -ne 0) { Fail "Tag '$tag' does not exist in this checkout. Push the tag (or create it on the version-bump commit) before dispatching the workflow." }
$tagCommit = $tagResult.Text.Trim()
if ($commit -cne $tagCommit) { Fail "HEAD ($commit) does not match tag '$tag' ($tagCommit). The checkout must be exactly at the release tag." }
Write-Ok "Checkout HEAD is tag '$tag' at $commit."

# --- Release state -----------------------------------------------------------------
if (-not [string]::IsNullOrWhiteSpace($ReleasesJsonFile)) {
    if (-not (Test-Path -LiteralPath $ReleasesJsonFile -PathType Leaf)) { Fail "ReleasesJsonFile not found: $ReleasesJsonFile" }
    $releaseList = @(Read-JsonFile -Path $ReleasesJsonFile)
} else {
    $releaseList = @(Get-GitHubReleaseList -Repository $repository)
}
$matching = @($releaseList | Where-Object { $null -ne $_ -and $_.tag_name -ceq $tag })
$drafts = @($matching | Where-Object { $_.draft -eq $true })
$published = @($matching | Where-Object { $_.draft -ne $true })
if (($drafts.Count + $published.Count) -gt 1) {
    Fail "Expected at most one release for tag '$tag' but found $($drafts.Count) draft(s) and $($published.Count) published. Resolve the duplicate releases on GitHub manually first."
}

$releaseId = ''
if ($publishOnly) {
    if ($drafts.Count -eq 1) {
        $releaseId = [string]$drafts[0].id
        Write-Info "Publish-only: found draft release id $releaseId."
    } elseif ($published.Count -eq 1) {
        $releaseId = [string]$published[0].id
        Write-Info "Publish-only: release for '$tag' is already published (id $releaseId); verification will run and publishing will be a no-op if it passes."
    } else {
        Fail "publish=true requires an existing release for '$tag' (draft or published) created by the build flow. Run workflow_dispatch with publish=false or push the tag first."
    }
} else {
    if ($published.Count -eq 1) {
        Fail "A published release already exists for '$tag' (id $($published[0].id)). Refusing to rebuild a published release; bump the version, commit and create a new tag instead."
    }
    if ($drafts.Count -eq 1) {
        $releaseId = [string]$drafts[0].id
        Write-Info "Resuming existing draft release id $releaseId for '$tag' (its metadata assets will be replaced during finalize)."
    } else {
        Write-Info "No release exists yet for '$tag'; tauri-action will create a draft release."
    }
}

# --- Signing configuration ---------------------------------------------------------
$signingMode = Get-SigningMode
if ($signingMode -eq 'signpath') {
    Write-Info 'Signing mode: signpath (all SignPath settings present; job "signpath" will request Authenticode signing in environment "release-signing").'
} else {
    Write-Info 'Signing mode: none (SignPath settings absent; the installer will be released UNSIGNED: signing_status=unsigned, signing_method=none).'
}

# --- Outputs -----------------------------------------------------------------------
$publishOnlyText = if ($publishOnly) { 'true' } else { 'false' }
Set-GitHubOutput -Name 'tag' -Value $tag
Set-GitHubOutput -Name 'version' -Value $version
Set-GitHubOutput -Name 'commit' -Value $commit
Set-GitHubOutput -Name 'signing_mode' -Value $signingMode
Set-GitHubOutput -Name 'publish_only' -Value $publishOnlyText
Set-GitHubOutput -Name 'release_id' -Value $releaseId

$modeDescription = if ($publishOnly) { 'publish-only: verify the existing release, then publish if every check passes (nothing is rebuilt or signed)' } else { 'build: create/resume a DRAFT release and verify it; it is NOT published by this run' }
$signingDescription = if ($signingMode -eq 'signpath') { 'SignPath Foundation signing requested (needs environment "release-signing" approval)' } else { 'unsigned (SignPath settings not configured)' }
if ($releaseId) { $releaseIdDescription = 'draft id ' + $releaseId } else { $releaseIdDescription = 'will be created by tauri-action' }

Add-GitHubStepSummary -Lines @(
    '### Release preflight',
    '',
    "| Field | Value |",
    "| --- | --- |",
    "| Repository | ``$repository`` |",
    "| Tag | ``$tag`` |",
    "| Version | ``$version`` |",
    "| Commit | ``$commit`` |",
    "| Mode | $modeDescription |",
    "| Signing | $signingDescription |",
    "| Release id | $releaseIdDescription |",
    ''
)

Write-Ok "Preflight passed for $tag ($signingMode signing, publish_only=$publishOnlyText)."
