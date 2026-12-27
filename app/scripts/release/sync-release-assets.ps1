#requires -Version 5.1
<#
.SYNOPSIS
    Make the DRAFT release's asset set exactly equal to -AssetsDirectory.

.DESCRIPTION
    Uses the GitHub REST API through `gh api` (never `gh release download`, which
    is documented for published releases and can miss drafts):
      * resolves the draft release by id (or by tag), refusing published releases;
      * creates a draft release for the tag if none exists (fallback; tauri-action
        normally creates it in the build job);
      * deletes every existing asset on that draft;
      * uploads the three staged files as raw octet-stream assets;
      * polls until the release reports exactly those three assets with the
        expected sizes (and SHA-256 digests when GitHub returns them).

    Idempotent: re-running replaces the full asset set. Only ever touches a draft.
#>
[CmdletBinding()]
param(
    [string]$Repository = '',
    [string]$Tag = '',
    [long]$ReleaseId = 0,
    [string]$AssetsDirectory = 'release-assets'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

if ([string]::IsNullOrWhiteSpace($Repository)) { $Repository = Get-EnvString -Name 'GITHUB_REPOSITORY' }
if ([string]::IsNullOrWhiteSpace($Tag)) { $Tag = Get-EnvString -Name 'RELEASE_TAG' }
if ($ReleaseId -le 0) {
    $idText = Get-EnvString -Name 'RELEASE_ID' -AllowMissing
    if ($idText -match '^\d+$') { $ReleaseId = [long]$idText }
}
if ($Repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { Fail "Repository '$Repository' is not of the form owner/repo." }
if ([string]::IsNullOrWhiteSpace($Tag)) { Fail 'Tag is required.' }
if (-not (Test-Path -LiteralPath $AssetsDirectory -PathType Container)) { Fail "Assets directory not found: $AssetsDirectory" }
$assetsFull = (Resolve-Path -LiteralPath $AssetsDirectory).Path

# --- Validate the local asset set --------------------------------------------------
$assetFiles = @(Get-ChildItem -LiteralPath $assetsFull -File -Force)
$subDirs = @(Get-ChildItem -LiteralPath $assetsFull -Directory -Force)
if ($subDirs.Count -gt 0) { Fail "Assets directory '$assetsFull' must contain only the three release files (found directories: $($subDirs.Name -join ', '))." }
$setupFiles = @($assetFiles | Where-Object { $_.Name -like '*-setup.exe' })
if ($assetFiles.Count -ne 3 -or $setupFiles.Count -ne 1 -or -not ($assetFiles.Name -contains 'SHA256SUMS.txt') -or -not ($assetFiles.Name -contains 'release-provenance.json')) {
    Fail ("Assets directory '$assetsFull' must contain exactly: one *-setup.exe, SHA256SUMS.txt and release-provenance.json. Found: " + (($assetFiles.Name | Sort-Object) -join ', '))
}
$expectedNames = @($setupFiles[0].Name, 'SHA256SUMS.txt', 'release-provenance.json')
$localHashes = @{}
foreach ($file in $assetFiles) { $localHashes[$file.Name] = Get-FileSha256 -Path $file.FullName }

Write-Section 'Sync release assets to DRAFT release'
Write-Info "Repository: $Repository; tag: $Tag; release id: $(if ($ReleaseId -gt 0) { $ReleaseId } else { '(resolve/create)' })"
Write-Info "Local asset set: $($expectedNames -join ', ')"

# --- Resolve or create the draft ---------------------------------------------------
$release = $null
if ($ReleaseId -gt 0) {
    $release = Get-GitHubReleaseById -Repository $Repository -ReleaseId $ReleaseId
} else {
    $matching = @(Get-GitHubReleaseList -Repository $Repository | Where-Object { $_.tag_name -ceq $Tag })
    if ($matching.Count -gt 1) { Fail "Expected at most one release for tag '$Tag' but found $($matching.Count)." }
    if ($matching.Count -eq 1) {
        $release = $matching[0]
    } else {
        Write-Info "No release exists for '$Tag' yet; creating a DRAFT release (fallback - tauri-action normally creates it in the build job)."
        $createResult = Invoke-Native -FilePath 'gh' -Arguments @(
            'api', '--method', 'POST', "repos/$Repository/releases",
            '-f', "tag_name=$Tag",
            '-f', "name=ResearchReader $Tag",
            '-F', 'draft=true',
            '-F', 'prerelease=false',
            '-f', 'body=Draft created by the ResearchReader release workflow. Assets are attached by sync-release-assets.ps1; the release is only published after the verify gate passes.'
        )
        if ($createResult.ExitCode -ne 0) { Fail "Could not create a draft release for '$Tag': $($createResult.Text)" }
        try { $created = $createResult.Text | ConvertFrom-Json } catch { Fail "gh returned invalid JSON while creating draft release: $($_.Exception.Message)" }
        $release = Get-GitHubReleaseById -Repository $Repository -ReleaseId ([long]$created.id)
    }
}
if ($release.tag_name -cne $Tag) { Fail "Release $($release.id) is for tag '$($release.tag_name)' but expected '$Tag'." }
if ($release.draft -ne $true) { Fail "Release $($release.id) for '$Tag' is already published. sync-release-assets only touches drafts; refusing to modify a public release." }
$releaseIdValue = [long]$release.id
Write-Ok "Draft release id $releaseIdValue resolved for $Tag."

# --- Delete every existing asset on the draft --------------------------------------
$existing = @($release.assets | Where-Object { $null -ne $_ })
if ($existing.Count -gt 0) {
    Write-Info "Deleting $($existing.Count) existing draft asset(s) so the asset set is replaced, not appended:"
    foreach ($asset in $existing) {
        Write-Info "  - $($asset.name) (id $($asset.id))"
        $deleteResult = Invoke-Native -FilePath 'gh' -Arguments @('api', '--method', 'DELETE', "repos/$Repository/releases/assets/$($asset.id)")
        if ($deleteResult.ExitCode -ne 0) {
            Write-Info "  note: DELETE exited $($deleteResult.ExitCode): $($deleteResult.Text)"
        }
    }
    $deleted = $false
    for ($attempt = 1; $attempt -le 10; $attempt++) {
        Start-Sleep -Seconds 3
        try { $check = Get-GitHubReleaseById -Repository $Repository -ReleaseId $releaseIdValue } catch { $check = $null }
        if ($null -ne $check -and @($check.assets | Where-Object { $null -ne $_ }).Count -eq 0) { $deleted = $true; break }
    }
    if (-not $deleted) { Fail "Existing assets on draft release $releaseIdValue did not disappear after deletion; refusing to upload a mixed asset set." }
    Write-Ok 'Draft asset list is empty.'
} else {
    Write-Info 'Draft has no existing assets.'
}

# --- Upload the new asset set ------------------------------------------------------
foreach ($name in $expectedNames) {
    $file = Join-Path $assetsFull $name
    $encodedName = [System.Uri]::EscapeDataString($name)
    $uploadResult = Invoke-Native -FilePath 'gh' -Arguments @(
        'api', '--method', 'POST',
        '-H', 'Content-Type: application/octet-stream',
        '--input', $file,
        "repos/$Repository/releases/$releaseIdValue/assets?name=$encodedName"
    )
    if ($uploadResult.ExitCode -ne 0) { Fail "Uploading '$name' to draft release $releaseIdValue failed (gh exit $($uploadResult.ExitCode)): $($uploadResult.Text)" }
    Write-Info "Uploaded $name ($((Get-Item -LiteralPath $file).Length) bytes)."
}

# --- Poll until GitHub reports the exact expected asset set -------------------------
$expectedSorted = (@($expectedNames | Sort-Object)) -join '|'
$finalRelease = $null
for ($attempt = 1; $attempt -le 15; $attempt++) {
    if ($attempt -gt 1) { Start-Sleep -Seconds 3 }
    try { $candidate = Get-GitHubReleaseById -Repository $Repository -ReleaseId $releaseIdValue } catch { $candidate = $null }
    if ($null -eq $candidate) { continue }
    $assetsNow = @($candidate.assets | Where-Object { $null -ne $_ })
    $namesNow = @($assetsNow | ForEach-Object { [string]$_.name })
    if ($assetsNow.Count -eq 3 -and ((@($namesNow | Sort-Object)) -join '|') -ceq $expectedSorted) { $finalRelease = $candidate; break }
}
if ($null -eq $finalRelease) {
    $tryRead = Get-GitHubReleaseById -Repository $Repository -ReleaseId $releaseIdValue
    $namesRead = @($tryRead.assets | Where-Object { $null -ne $_ } | ForEach-Object { [string]$_.name })
    Fail "After upload the draft release $releaseIdValue does not expose exactly the expected 3 assets. Found: $($namesRead -join ', ')."
}

foreach ($asset in @($finalRelease.assets | Where-Object { $null -ne $_ })) {
    $name = [string]$asset.name
    $localFile = Join-Path $assetsFull $name
    $localSize = (Get-Item -LiteralPath $localFile).Length
    $remoteSize = [long]$asset.size
    if ($remoteSize -ne $localSize) { Fail "GitHub reports size $remoteSize for '$name' but the local file is $localSize bytes." }
    $digestProperty = $asset.PSObject.Properties['digest']
    if ($null -ne $digestProperty -and -not [string]::IsNullOrWhiteSpace([string]$digestProperty.Value)) {
        $expectedDigest = 'sha256:' + $localHashes[$name]
        if ([string]$digestProperty.Value -ine $expectedDigest) { Fail "GitHub digest for '$name' is '$($digestProperty.Value)' but the local file hashes to '$expectedDigest'." }
    }
}
Write-Ok "Draft release $releaseIdValue now has exactly the 3 expected assets with matching sizes/digests."

Add-GitHubStepSummary -Lines @(
    '### Draft assets synchronized',
    '',
    "- Draft release id: ``$releaseIdValue`` (tag ``$Tag``)",
    "- Assets replaced with: $((($expectedNames | ForEach-Object { '``' + $_ + '``' }) -join ', '))",
    "- Status: draft (not published)",
    ''
)
