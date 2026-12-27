#requires -Version 5.1
<#
.SYNOPSIS
    Verify GitHub artifact attestations (SLSA build provenance) for the release assets.

.DESCRIPTION
    The finalize job generates a GitHub artifact attestation (actions/attest@v4)
    for the subjects listed in SHA256SUMS.txt: the installer and
    release-provenance.json. This script checks, with the GitHub CLI, that BOTH
    assets have a trusted build-provenance attestation whose signing workflow is
    this repository's .github/workflows/release.yml.

    It also re-checks, from the files in -AssetsDirectory, that the installer and
    release-provenance.json match SHA256SUMS.txt, so it never verifies a stale or
    partially replaced asset set.

    Requires the gh CLI (>= 2.67 is assumed; newer flags are feature-detected via
    `gh attestation verify --help`) and GH_TOKEN with attestations:read (plus
    contents:read / actions:read for private repositories).

.EXAMPLE
    ./verify-attestations.ps1 -AssetsDirectory "$env:RUNNER_TEMP/release-verify"
#>
[CmdletBinding()]
param(
    [string]$Repository = '',
    [string]$Tag = '',
    [string]$AssetsDirectory = '',
    [string]$RepoRoot = '',
    [string]$ExpectedWorkflowPath = '.github/workflows/release.yml',
    [string]$ExpectedSignerWorkflow = '',
    [string]$PredicateType = 'https://slsa.dev/provenance/v1'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

function Get-TextTail {
    param([string]$Text = '', [int]$Max = 1800)
    if ([string]::IsNullOrEmpty($Text)) { return '(no output)' }
    if ($Text.Length -le $Max) { return $Text }
    return '...' + $Text.Substring($Text.Length - $Max)
}

if ([string]::IsNullOrWhiteSpace($RepoRoot)) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
if ([string]::IsNullOrWhiteSpace($Repository)) { $Repository = Get-EnvString -Name 'GITHUB_REPOSITORY' }
if ([string]::IsNullOrWhiteSpace($Tag)) { $Tag = Get-EnvString -Name 'RELEASE_TAG' }
if ([string]::IsNullOrWhiteSpace($AssetsDirectory)) { $AssetsDirectory = Get-EnvString -Name 'VERIFY_DOWNLOAD_DIR' -AllowMissing }
if ([string]::IsNullOrWhiteSpace($AssetsDirectory)) { Fail 'AssetsDirectory is required: pass -AssetsDirectory or set VERIFY_DOWNLOAD_DIR.' }
if ([string]::IsNullOrWhiteSpace($ExpectedSignerWorkflow)) { $ExpectedSignerWorkflow = "$Repository/$ExpectedWorkflowPath" }

Write-Section 'Verify GitHub artifact attestations'
if ($Repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { Fail "Repository '$Repository' is not of the form owner/repo." }
if (-not (Test-Path -LiteralPath $AssetsDirectory -PathType Container)) { Fail "Assets directory not found: $AssetsDirectory" }
$assetsPath = (Resolve-Path -LiteralPath $AssetsDirectory).Path
Write-Info "Repository: $Repository; tag: $Tag"
Write-Info "Assets directory: $assetsPath"
Write-Info "Expected signer workflow: $ExpectedSignerWorkflow"
Write-Info "Attestation predicate type: $PredicateType"

# --- Re-check the local asset set so we verify exactly what SHA256SUMS describes ------
$provPath = Join-Path $assetsPath 'release-provenance.json'
$prov = Read-JsonFile -Path $provPath
$provCtx = 'release-provenance.json'
if ((Get-RequiredString -Root $prov -Path 'tag' -Context $provCtx) -cne $Tag) { Fail "release-provenance.json tag does not match '$Tag'." }
$filename = Get-RequiredString -Root $prov -Path 'installer.filename' -Context $provCtx
$expectedInstallerSha = Get-RequiredString -Root $prov -Path 'installer.sha256' -Context $provCtx
if ($filename -match '[\\/]') { Fail "release-provenance.json installer.filename '$filename' must be a bare file name." }
$installerPath = Join-Path $assetsPath $filename
if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) { Fail "Installer '$filename' was not found in '$assetsPath'." }
$installerSha = Get-FileSha256 -Path $installerPath
if ($installerSha -cne $expectedInstallerSha) { Fail "Installer '$filename' sha256 ($installerSha) does not match release-provenance.json ($expectedInstallerSha); refusing to verify attestations for a stale asset." }
$provSha = Get-FileSha256 -Path $provPath

$sumsPath = Join-Path $assetsPath 'SHA256SUMS.txt'
if (-not (Test-Path -LiteralPath $sumsPath -PathType Leaf)) { Fail "SHA256SUMS.txt was not found in '$assetsPath'." }
$hashByName = @{}
foreach ($rawLine in @((Read-Utf8Text -Path $sumsPath) -split "`n")) {
    $line = $rawLine.TrimEnd("`r")
    if ($line -eq '') { continue }
    $match = [regex]::Match($line, '^([0-9a-f]{64})  (.+)$')
    if (-not $match.Success) { Fail "SHA256SUMS.txt has a malformed line: '$line'." }
    $hashByName[$match.Groups[2].Value] = $match.Groups[1].Value
}
if (-not $hashByName.ContainsKey($filename)) { Fail "SHA256SUMS.txt does not list '$filename'." }
if ($hashByName[$filename] -cne $installerSha) { Fail "SHA256SUMS.txt hash for '$filename' does not match the actual file." }
if (-not $hashByName.ContainsKey('release-provenance.json')) { Fail "SHA256SUMS.txt does not list 'release-provenance.json'." }
if ($hashByName['release-provenance.json'] -cne $provSha) { Fail "SHA256SUMS.txt hash for 'release-provenance.json' does not match the actual file." }
Write-Ok "Local asset set matches SHA256SUMS.txt: $filename ($installerSha) and release-provenance.json ($provSha)."

# --- gh capabilities -------------------------------------------------------------------
if ($null -eq (Get-Command -Name 'gh' -ErrorAction SilentlyContinue)) {
    Fail "GitHub CLI 'gh' was not found on PATH; it is required for gh attestation verify."
}
$helpResult = Invoke-Native -FilePath 'gh' -Arguments @('attestation', 'verify', '--help')
$helpText = [string]$helpResult.Text
$supportsDenySelfHosted = ($helpText -match '--deny-self-hosted-runners')
$supportsPredicateType = ($helpText -match '--predicate-type')
$supportsFormat = ($helpText -match '--format')
$versionResult = Invoke-Native -FilePath 'gh' -Arguments @('--version')
if ($versionResult.ExitCode -eq 0 -and $versionResult.Lines.Count -gt 0) { Write-Info "gh: $($versionResult.Lines[0])" }
if (-not $supportsPredicateType) { Write-Info 'This gh version does not expose --predicate-type; relying on the default SLSA provenance predicate.' }
if ($supportsDenySelfHosted) {
    Write-Info 'gh supports --deny-self-hosted-runners; the attestation policy will reject self-hosted runners.'
} else {
    Write-Info 'This gh version does not expose --deny-self-hosted-runners; verify-release.ps1 independently checked the recorded builder (os=Windows, GitHub-hosted image).'
}

function Test-AttestationForAsset {
    param(
        [Parameter(Mandatory = $true)][string]$AssetPath,
        [Parameter(Mandatory = $true)][string]$Label
    )
    $arguments = @('attestation', 'verify', $AssetPath, '--repo', $Repository, '--signer-workflow', $ExpectedSignerWorkflow)
    if ($supportsPredicateType) { $arguments += @('--predicate-type', $PredicateType) }
    if ($supportsDenySelfHosted) { $arguments += '--deny-self-hosted-runners' }
    if ($supportsFormat) { $arguments += @('--format', 'json') }
    $result = Invoke-Native -FilePath 'gh' -Arguments $arguments
    if ($result.ExitCode -ne 0) {
        Fail ("gh attestation verify failed for $Label (exit $($result.ExitCode)). The asset may lack a build-provenance attestation signed by workflow '$ExpectedSignerWorkflow', or GH_TOKEN may lack attestations:read. Output: " + (Get-TextTail -Text $result.Text -Max 1800))
    }
    $resultCount = 0
    if ($supportsFormat) {
        try {
            $parsed = $result.Text | ConvertFrom-Json
            $resultCount = @($parsed).Count
            if ($resultCount -lt 1) { Fail "gh attestation verify returned no verification results for $Label." }
        } catch {
            # gh may prefix JSON with warnings on some versions; a zero exit code from
            # `gh attestation verify <path> --signer-workflow ...` already means the
            # attestation cryptographically verified against the artifact digest.
            Write-Info "Could not parse gh's JSON output for $Label ($($_.Exception.Message)); relying on the zero exit code."
        }
    }
    if ($resultCount -gt 0) {
        Write-Ok "Attestation verified for $Label ($resultCount verification result(s)); signer workflow $ExpectedSignerWorkflow; predicate $PredicateType."
    } else {
        Write-Ok "Attestation verified for $Label (gh exit 0); signer workflow $ExpectedSignerWorkflow."
    }
}

Test-AttestationForAsset -AssetPath $installerPath -Label "installer '$filename'"
Test-AttestationForAsset -AssetPath $provPath -Label "'release-provenance.json'"

Add-GitHubStepSummary -Lines @(
    '### GitHub artifact attestation verification: PASSED',
    '',
    "- Installer: ``$filename`` (sha256 ``$installerSha``)",
    '- ``release-provenance.json`` is covered by the same build-provenance attestation',
    "- Signer workflow: ``$ExpectedSignerWorkflow``",
    "- Predicate type: ``$PredicateType``",
    "- Self-hosted runner attestations denied: $(if ($supportsDenySelfHosted) { 'yes' } else { 'not supported by this gh version' })",
    ''
)

Write-Host ''
Write-Ok 'GitHub artifact attestation verification PASSED for the installer and release-provenance.json.'
