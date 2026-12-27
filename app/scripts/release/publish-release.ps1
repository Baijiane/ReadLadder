#requires -Version 5.1
<#
.SYNOPSIS
    Publish a previously verified ResearchReader DRAFT release.

.DESCRIPTION
    This is the only script in the release pipeline that removes the draft flag.
    It is deliberately narrow and refuses to run unless BOTH:
      * GITHUB_EVENT_NAME is `workflow_dispatch` (tag pushes never publish), and
      * PUBLISH_REQUESTED is the literal string `true`
        (the workflow sets it from the `publish` dispatch input).

    The workflow calls this script from a separate `publish` job that depends on
    the `verify` job (and re-runs the same verification before calling it).

    Steps:
      1. Resolve the release by id or tag (drafts are visible to the write token).
      2. If it is already published, exit successfully (idempotent retry).
      3. Sanity-check that the draft still carries the verified 3-asset set.
      4. Publish with `gh release edit <tag> --draft=false --repo <owner/repo>`.
         If gh cannot resolve the draft (older gh, tag/draft lookup races), fall
         back to PATCH /repos/{owner}/{repo}/releases/{id} {"draft":false}.
      5. Re-read the release and require draft=false and the expected tag.
#>
[CmdletBinding()]
param(
    [string]$Repository = '',
    [string]$Tag = '',
    [long]$ReleaseId = 0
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
$eventName = Get-EnvString -Name 'GITHUB_EVENT_NAME' -AllowMissing
$publishRequested = Get-EnvString -Name 'PUBLISH_REQUESTED' -AllowMissing

Write-Section 'Publish verified draft release'
if ($Repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { Fail "Repository '$Repository' is not of the form owner/repo." }
if ($Tag -notmatch '^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { Fail "Tag '$Tag' is not a release tag of the form v<semver>." }

if ($eventName -ne 'workflow_dispatch') {
    Fail "publish-release.ps1 only runs for workflow_dispatch events (GITHUB_EVENT_NAME is '$eventName'). Tag pushes must never publish automatically; re-dispatch with publish=false to build and publish=true to publish."
}
if ($publishRequested -ne 'true') {
    Fail "Publishing was not requested: PUBLISH_REQUESTED is '$publishRequested' (expected 'true'). Dispatch the workflow with publish=true."
}

if ($ReleaseId -gt 0) {
    $release = Get-GitHubReleaseById -Repository $Repository -ReleaseId $ReleaseId
} else {
    $release = Find-ReleaseByTag -Repository $Repository -Tag $Tag -AllowPublished
}
if ($release.tag_name -cne $Tag) { Fail "Release id $($release.id) is for tag '$($release.tag_name)' but expected '$Tag'." }

if ($release.draft -ne $true) {
    Write-Ok "Release '$Tag' (id $($release.id)) is already published: $($release.html_url). Nothing to do."
    Set-GitHubOutput -Name 'release_id' -Value ([string]$release.id)
    Set-GitHubOutput -Name 'release_url' -Value ([string]$release.html_url)
    Add-GitHubStepSummary -Lines @(
        '### Publish: already published',
        '',
        "Release ``$Tag`` (id $($release.id)) is already public: $($release.html_url)",
        ''
    )
    exit 0
}

# --- Guard: only publish a draft that still carries the verified asset set ------------
$draftAssets = @($release.assets | Where-Object { $null -ne $_ })
$draftInstallerAssets = @($draftAssets | Where-Object { [string]$_.name -like '*-setup.exe' })
if ($draftAssets.Count -ne 3 -or $draftInstallerAssets.Count -ne 1) {
    $names = (@($draftAssets | ForEach-Object { [string]$_.name })) -join ', '
    Fail "Draft release '$Tag' (id $($release.id)) no longer has the verified 3-asset set (found $($draftAssets.Count) assets: [$names]). Re-run the verify job (dispatch publish=true) after fixing the draft; refusing to publish."
}
Write-Ok "Draft release '$Tag' (id $($release.id)) still carries the 3-asset set: $((@($draftAssets | ForEach-Object { [string]$_.name })) -join ', ')."

# --- Publish ---------------------------------------------------------------------------
$editResult = $null
for ($attempt = 1; $attempt -le 3; $attempt++) {
    Write-Info "Publishing draft with 'gh release edit $Tag --draft=false' (attempt $attempt of 3)..."
    $editResult = Invoke-Native -FilePath 'gh' -Arguments @('release', 'edit', $Tag, '--draft=false', '--repo', $Repository)
    if ($editResult.ExitCode -eq 0) { break }
    Write-Info "gh release edit failed (exit $($editResult.ExitCode)): $($editResult.Text.Trim())"
    if ($attempt -lt 3) { Start-Sleep -Seconds (2 * $attempt) }
}

if ($editResult.ExitCode -ne 0) {
    Write-Info 'gh release edit did not publish the draft; falling back to a REST PATCH against the exact release id...'
    $payloadPath = Join-Path ([System.IO.Path]::GetTempPath()) ('researchreader-publish-' + [guid]::NewGuid().ToString('N') + '.json')
    Write-Utf8TextNoBom -Path $payloadPath -Text "{`"draft`":false}"
    try {
        $patchResult = Invoke-Native -FilePath 'gh' -Arguments @('api', '--method', 'PATCH', "repos/$Repository/releases/$($release.id)", '--input', $payloadPath)
    } finally {
        Remove-Item -LiteralPath $payloadPath -Force -ErrorAction SilentlyContinue
    }
    if ($patchResult.ExitCode -ne 0) {
        Fail ("Could not publish release '$Tag' (id $($release.id)): 'gh release edit --draft=false' failed and the REST PATCH fallback also failed. " +
            "gh edit output: $($editResult.Text.Trim()) | PATCH output: $($patchResult.Text.Trim())")
    }
    Write-Ok 'REST PATCH fallback returned success.'
}

# --- Confirm the public state ----------------------------------------------------------
$published = $null
for ($check = 1; $check -le 6; $check++) {
    $published = Get-GitHubReleaseById -Repository $Repository -ReleaseId ([long]$release.id)
    if ($published.draft -eq $false) { break }
    Start-Sleep -Seconds 2
}
if ($published.draft -ne $false) { Fail "Release '$Tag' (id $($release.id)) still reports draft=true after publishing. Check https://github.com/$Repository/releases and do not announce the release yet." }
if ($published.tag_name -cne $Tag) { Fail "Published release id $($published.id) reports tag '$($published.tag_name)' instead of '$Tag'." }
$publishedUrl = [string]$published.html_url
if ([string]::IsNullOrWhiteSpace($publishedUrl)) { $publishedUrl = "https://github.com/$Repository/releases/tag/$Tag" }
Write-Ok "Release '$Tag' is now published (draft=false): $publishedUrl"

Set-GitHubOutput -Name 'release_id' -Value ([string]$published.id)
Set-GitHubOutput -Name 'release_url' -Value $publishedUrl
Add-GitHubStepSummary -Lines @(
    '### Release published: PASSED',
    '',
    "- Release: ``$Tag`` (id $($published.id))",
    "- URL: $publishedUrl",
    '- Verification: the verify job passed and this job re-ran verify-release.ps1 + verify-attestations.ps1 on a fresh download immediately before this step.',
    '- Signing state is recorded in the release assets (release-provenance.json signing_status); this script never changes signature claims.',
    ''
)

Write-Host ''
Write-Ok "Release '$Tag' published successfully."
