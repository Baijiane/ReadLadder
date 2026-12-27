#requires -Version 5.1
<#
.SYNOPSIS
    Offline self-test for the ResearchReader release scripts.

.DESCRIPTION
    Exercises the release scripts that can run without GitHub, SignPath or the
    network, using a throw-away git repository under %TEMP% and the already
    built, unsigned local installer as the PE fixture.

    Tested here:
      - preflight.ps1               build mode, publish-only mode, refusals, signing-mode all-or-none
      - resolve-installer.ps1       locating + naming + SHA-256
      - assert-signature.ps1        unsigned policy pass, "signed" policy on an unsigned PE fails
      - stage-release-assets.ps1    three final assets, provenance contents, SHA256SUMS.txt, UTF-8 no BOM
      - verify-release.ps1          offline asset-directory mode: pass, tampered installer fails,
                                    a forged "signed" claim on an unsigned installer fails
      - signpath-artifact-configuration.xml   well-formed XML; wildcard covers the real filename
      - toolchain-versions.ps1      only when rustc and cargo are on PATH (they are on GitHub runners)

    NOT tested here (and NOT run anywhere in this repo yet):
      - any `gh api` call, draft creation/asset upload (sync-release-assets.ps1, tauri-action)
      - `gh attestation verify` (verify-attestations.ps1) and actions/attest@v4
      - the SignPath action and Authenticode signing (needs SignPath account + secrets)
      - `gh release edit --draft=false` (publish-release.ps1)
      - the GitHub Actions workflow itself (no git repository / remote exists yet)

    This script never contacts the network. It only reads the repo and writes
    to a temporary directory that is deleted afterwards (unless -KeepWorkDirectory).

.PARAMETER InstallerFixture
    Path to an unsigned ResearchReader_0.1.0_x64-setup.exe. Defaults to the
    installer preserved under docs/evidence/phase7/.

.PARAMETER ReportPath
    Optional path for a small JSON summary (pass count, failures, checks).

.PARAMETER KeepWorkDirectory
    Keep the temporary directory for inspection.

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File app/scripts/release/test-release-scripts.ps1
#>
[CmdletBinding()]
param(
    [string]$InstallerFixture = '',
    [string]$ReportPath = '',
    [switch]$KeepWorkDirectory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
if ([string]::IsNullOrWhiteSpace($InstallerFixture)) {
    $InstallerFixture = Join-Path $RepoRoot 'docs\evidence\phase7\ResearchReader_0.1.0_x64-setup.exe'
}
if (-not (Test-Path -LiteralPath $InstallerFixture -PathType Leaf)) {
    throw "Installer fixture not found: '$InstallerFixture'. Pass -InstallerFixture <path to ResearchReader_0.1.0_x64-setup.exe>."
}
$InstallerFixture = (Resolve-Path -LiteralPath $InstallerFixture).Path
$ExpectedInstallerName = 'ResearchReader_0.1.0_x64-setup.exe'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$WorkRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('rr-release-selftest-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $WorkRoot -Force | Out-Null

# ---------------------------------------------------------------------------
# Tiny assertion helpers
# ---------------------------------------------------------------------------
$script:PassCount = 0
$script:FailureMessages = New-Object 'System.Collections.Generic.List[string]'
$script:SkipMessages = New-Object 'System.Collections.Generic.List[string]'

function Show-Case {
    param([string]$Title)
    Write-Host ''
    Write-Host "=== $Title ===" -ForegroundColor Cyan
}

function Add-Pass {
    param([string]$Message)
    $script:PassCount++
    Write-Host "  [PASS] $Message" -ForegroundColor Green
}

function Add-Fail {
    param([string]$Message)
    $script:FailureMessages.Add($Message) | Out-Null
    Write-Host "  [FAIL] $Message" -ForegroundColor Red
}

function Add-Skip {
    param([string]$Message)
    $script:SkipMessages.Add($Message) | Out-Null
    Write-Host "  [SKIP] $Message" -ForegroundColor Yellow
}

function Assert-That {
    param([bool]$Condition, [string]$Message)
    if ($Condition) { Add-Pass $Message } else { Add-Fail $Message }
}

# ---------------------------------------------------------------------------
# Environment variable isolation (all state is restored in the finally block)
# ---------------------------------------------------------------------------
$TrackedEnv = @(
    'GITHUB_REPOSITORY', 'GITHUB_EVENT_NAME', 'RELEASE_TAG', 'PUBLISH_ONLY',
    'SIGNPATH_API_TOKEN', 'SIGNPATH_ORGANIZATION_ID', 'SIGNPATH_PROJECT_SLUG',
    'SIGNPATH_SIGNING_POLICY_SLUG', 'SIGNPATH_ARTIFACT_CONFIGURATION_SLUG',
    'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY',
    'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_RUN_NUMBER', 'GITHUB_WORKFLOW',
    'GITHUB_REF', 'GITHUB_SHA', 'GITHUB_SERVER_URL',
    'RUNNER_OS', 'RUNNER_ARCH', 'RUNNER_NAME', 'RUNNER_ENVIRONMENT', 'ImageOS', 'ImageVersion',
    'NODE_VERSION', 'NPM_VERSION', 'RUSTC_VERSION', 'CARGO_VERSION',
    'APP_VERSION', 'RELEASE_COMMIT', 'SIGNING_MODE', 'EXPECTED_FILENAME',
    'ARTIFACT_PATHS_JSON', 'RELEASE_ID', 'ALLOW_PUBLISHED', 'CHECK_WORKFLOW_RUN',
    'VERIFY_DOWNLOAD_DIR', 'PUBLISH_REQUESTED', 'GH_TOKEN', 'GITHUB_TOKEN'
)
$script:OriginalEnv = @{}
foreach ($name in $TrackedEnv) {
    $script:OriginalEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

function Clear-TrackedEnv {
    foreach ($name in $TrackedEnv) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
}

function Set-TrackedEnv {
    param([hashtable]$Values)
    foreach ($key in $Values.Keys) {
        [Environment]::SetEnvironmentVariable($key, [string]$Values[$key], 'Process')
    }
}

function Restore-TrackedEnv {
    foreach ($name in $TrackedEnv) {
        [Environment]::SetEnvironmentVariable($name, $script:OriginalEnv[$name], 'Process')
    }
}

# ---------------------------------------------------------------------------
# Generic helpers
# ---------------------------------------------------------------------------
function Invoke-ReleaseScript {
    param(
        [string]$ScriptName,
        [hashtable]$Arguments = @{}
    )
    $path = Join-Path $PSScriptRoot $ScriptName
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Script not found: $path" }
    $global:LASTEXITCODE = 0
    $previous = $ErrorActionPreference
    $output = ''
    $threw = $false
    $exceptionText = ''
    try {
        $ErrorActionPreference = 'Continue'
        # A hashtable splat is required: array splatting would pass '-Name' strings
        # positionally instead of binding the named parameters.
        $output = (& $path @Arguments *>&1 | Out-String)
    }
    catch {
        $threw = $true
        $exceptionText = $_.Exception.Message
        if ([string]::IsNullOrWhiteSpace($output)) { $output = $exceptionText }
    }
    finally {
        $ErrorActionPreference = $previous
    }
    return [pscustomobject]@{
        Failed        = $threw
        Output        = $output
        ExceptionText = $exceptionText
        ExitCode      = $global:LASTEXITCODE
    }
}

function Read-OutputFile {
    param([string]$Path)
    $result = @{}
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        foreach ($line in @(Get-Content -LiteralPath $Path)) {
            $index = $line.IndexOf('=')
            if ($index -gt 0) { $result[$line.Substring(0, $index)] = $line.Substring($index + 1) }
        }
    }
    return $result
}

function New-EmptyFile {
    param([string]$Path)
    [System.IO.File]::WriteAllText($Path, '', $Utf8NoBom)
    return $Path
}

function Write-Utf8 {
    param([string]$Path, [string]$Text)
    [System.IO.File]::WriteAllText($Path, $Text, $Utf8NoBom)
}

function Get-Prop {
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Copy-Assets {
    param([string]$Source, [string]$Name)
    $destination = Join-Path $WorkRoot $Name
    Copy-Item -LiteralPath $Source -Destination $destination -Recurse -Force
    return $destination
}

function Show-OutputExcerpt {
    param([string]$Text, [int]$MaxLength = 1200)
    if ([string]::IsNullOrWhiteSpace($Text)) { return }
    $trimmed = $Text.Trim()
    if ($trimmed.Length -gt $MaxLength) { $trimmed = $trimmed.Substring(0, $MaxLength) + ' ...' }
    Write-Host '    ---- output excerpt ----' -ForegroundColor DarkGray
    foreach ($line in ($trimmed -split "`r?`n")) { Write-Host "    $line" -ForegroundColor DarkGray }
}

$exitCode = 1
$summary = $null
try {
    # -----------------------------------------------------------------------
    # Build a throw-away repository pinned to tag v0.1.0.
    # -----------------------------------------------------------------------
    Show-Case 'Fixture: throw-away git repository at v0.1.0'
    $FakeRepo = Join-Path $WorkRoot 'repo'
    New-Item -ItemType Directory -Path (Join-Path $FakeRepo 'app\src-tauri') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $FakeRepo 'app\scripts\release') -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'app\package.json') -Destination (Join-Path $FakeRepo 'app\package.json')
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'app\src-tauri\tauri.conf.json') -Destination (Join-Path $FakeRepo 'app\src-tauri\tauri.conf.json')
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'app\src-tauri\Cargo.toml') -Destination (Join-Path $FakeRepo 'app\src-tauri\Cargo.toml')
    Copy-Item -Path (Join-Path $RepoRoot 'app\scripts\release\*') -Destination (Join-Path $FakeRepo 'app\scripts\release') -Recurse -Force
    & git -C $FakeRepo init --quiet
    if ($LASTEXITCODE -ne 0) { throw 'git init failed in the temporary fixture repository' }
    & git -C $FakeRepo config user.email 'release-selftest@example.invalid'
    & git -C $FakeRepo config user.name 'Release selftest'
    & git -C $FakeRepo add -A
    & git -C $FakeRepo commit --quiet -m 'Release selftest fixture v0.1.0'
    if ($LASTEXITCODE -ne 0) { throw 'git commit failed in the temporary fixture repository' }
    & git -C $FakeRepo tag v0.1.0
    if ($LASTEXITCODE -ne 0) { throw 'git tag failed in the temporary fixture repository' }
    $Commit = (& git -C $FakeRepo rev-parse HEAD).Trim()
    $TagCommit = (& git -C $FakeRepo rev-parse 'refs/tags/v0.1.0^{commit}').Trim()
    Assert-That ($Commit.Length -eq 40 -and $Commit -ceq $TagCommit) "fixture repo has tag v0.1.0 at $Commit"

    $ReleasesEmpty = Join-Path $WorkRoot 'releases-empty.json'
    Write-Utf8 -Path $ReleasesEmpty -Text '[]'
    $ReleasesDraft = Join-Path $WorkRoot 'releases-draft.json'
    Write-Utf8 -Path $ReleasesDraft -Text '[{"id":4242,"tag_name":"v0.1.0","draft":true,"prerelease":false}]'
    $ReleasesPublished = Join-Path $WorkRoot 'releases-published.json'
    Write-Utf8 -Path $ReleasesPublished -Text '[{"id":4242,"tag_name":"v0.1.0","draft":false,"prerelease":false}]'

    $summaryFile = Join-Path $WorkRoot 'summary.md'

    # -----------------------------------------------------------------------
    # 1. preflight.ps1
    # -----------------------------------------------------------------------
    Show-Case 'preflight.ps1: build mode (push tag, no SignPath settings)'
    $out = New-EmptyFile (Join-Path $WorkRoot 'out-preflight-build.txt')
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'push'; RELEASE_TAG = 'v0.1.0'; PUBLISH_ONLY = 'false'
        GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesEmpty }
    Assert-That (-not $r.Failed) 'build-mode preflight succeeds with no release and no SignPath configuration'
    if ($r.Failed) { Show-OutputExcerpt $r.Output }
    $o = Read-OutputFile $out
    Assert-That ($o['tag'] -eq 'v0.1.0') 'preflight output tag=v0.1.0'
    Assert-That ($o['version'] -eq '0.1.0') 'preflight output version=0.1.0'
    Assert-That ($o['commit'] -ceq $Commit) 'preflight output commit=tag commit'
    Assert-That ($o['signing_mode'] -eq 'none') 'preflight output signing_mode=none when SignPath settings are absent'
    Assert-That ($o['publish_only'] -eq 'false') 'preflight output publish_only=false for a tag push'
    Assert-That ($o['release_id'] -eq '') 'preflight output release_id is empty when no draft exists yet'

    Show-Case 'preflight.ps1: publish-only mode on an existing draft'
    $out = New-EmptyFile (Join-Path $WorkRoot 'out-preflight-publish.txt')
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'workflow_dispatch'; RELEASE_TAG = 'v0.1.0'; PUBLISH_ONLY = 'true'
        GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesDraft }
    Assert-That (-not $r.Failed) 'publish-only preflight succeeds when a draft exists'
    if ($r.Failed) { Show-OutputExcerpt $r.Output }
    $o = Read-OutputFile $out
    Assert-That ($o['publish_only'] -eq 'true') 'publish-only preflight output publish_only=true'
    Assert-That ($o['release_id'] -eq '4242') 'publish-only preflight resolves the draft release id (4242)'
    Assert-That ($o['signing_mode'] -eq 'none') 'publish-only preflight with no SignPath secrets reports signing_mode=none'

    Show-Case 'preflight.ps1: build mode refuses to overwrite a published release'
    $out = New-EmptyFile (Join-Path $WorkRoot 'out-preflight-published.txt')
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'push'; RELEASE_TAG = 'v0.1.0'; PUBLISH_ONLY = 'false'
        GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesPublished }
    Assert-That $r.Failed 'build-mode preflight fails if a published release already exists for the tag'
    Assert-That ($r.Output -match 'published release already exists') 'failure message explains the published release refusal'
    if (-not ($r.Output -match 'published release already exists')) { Show-OutputExcerpt $r.Output }

    Show-Case 'preflight.ps1: publish-only mode refuses a missing release'
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'workflow_dispatch'; RELEASE_TAG = 'v0.1.0'; PUBLISH_ONLY = 'true'
        GITHUB_OUTPUT = (New-EmptyFile (Join-Path $WorkRoot 'out-preflight-publish-missing.txt')); GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesEmpty }
    Assert-That $r.Failed 'publish-only preflight fails when no release exists for the tag'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output }

    Show-Case 'preflight.ps1: publish-only is refused on a tag push'
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'push'; RELEASE_TAG = 'v0.1.0'; PUBLISH_ONLY = 'true'
        GITHUB_OUTPUT = (New-EmptyFile (Join-Path $WorkRoot 'out-preflight-push-publish.txt')); GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesDraft }
    Assert-That $r.Failed 'preflight refuses publish-only mode on a push event'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output }

    Show-Case 'preflight.ps1: signing configuration is all-or-none'
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'push'; RELEASE_TAG = 'v0.1.0'; PUBLISH_ONLY = 'false'
        GITHUB_OUTPUT = (New-EmptyFile (Join-Path $WorkRoot 'out-preflight-partial.txt')); GITHUB_STEP_SUMMARY = $summaryFile
        SIGNPATH_API_TOKEN = 'selftest-not-a-real-token'
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesEmpty }
    Assert-That $r.Failed 'preflight fails when only some SignPath settings are present (no silent downgrade)'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output }

    Clear-TrackedEnv
    $out = New-EmptyFile (Join-Path $WorkRoot 'out-preflight-signpath.txt')
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'push'; RELEASE_TAG = 'v0.1.0'; PUBLISH_ONLY = 'false'
        GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile
        SIGNPATH_API_TOKEN = 'selftest-not-a-real-token'
        SIGNPATH_ORGANIZATION_ID = '00000000-0000-0000-0000-000000000000'
        SIGNPATH_PROJECT_SLUG = 'researchreader-selftest'; SIGNPATH_SIGNING_POLICY_SLUG = 'release-signing-selftest'
        SIGNPATH_ARTIFACT_CONFIGURATION_SLUG = 'nsis-installer-selftest'
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesEmpty }
    Assert-That (-not $r.Failed) 'preflight succeeds when all five SignPath settings are present'
    if ($r.Failed) { Show-OutputExcerpt $r.Output }
    $o = Read-OutputFile $out
    Assert-That ($o['signing_mode'] -eq 'signpath') 'preflight outputs signing_mode=signpath when all five settings exist'

    Show-Case 'preflight.ps1: tag/version guards'
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; GITHUB_EVENT_NAME = 'push'; RELEASE_TAG = 'v0.2.0'; PUBLISH_ONLY = 'false'
        GITHUB_OUTPUT = (New-EmptyFile (Join-Path $WorkRoot 'out-preflight-wrongtag.txt')); GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'preflight.ps1' -Arguments @{ RepoRoot = $FakeRepo; ReleasesJsonFile = $ReleasesEmpty }
    Assert-That $r.Failed 'preflight fails when tag version does not match package.json/tauri.conf.json/Cargo.toml'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output }

    # -----------------------------------------------------------------------
    # 2. resolve-installer.ps1
    # -----------------------------------------------------------------------
    Show-Case 'resolve-installer.ps1'
    $ResolveDir = Join-Path $WorkRoot 'resolve'
    New-Item -ItemType Directory -Path $ResolveDir -Force | Out-Null
    $ResolveInstaller = Join-Path $ResolveDir $ExpectedInstallerName
    Copy-Item -LiteralPath $InstallerFixture -Destination $ResolveInstaller
    $ResolveSha = (Get-FileHash -LiteralPath $ResolveInstaller -Algorithm SHA256).Hash.ToLowerInvariant()

    $out = New-EmptyFile (Join-Path $WorkRoot 'out-resolve.txt')
    Clear-TrackedEnv
    $ArtifactPathsJson = ConvertTo-Json -InputObject @($ResolveInstaller) -Compress
    Set-TrackedEnv @{
        APP_VERSION = '0.1.0'; ARTIFACT_PATHS_JSON = $ArtifactPathsJson
        GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'resolve-installer.ps1' -Arguments @{ SearchDirectory = $ResolveDir }
    Assert-That (-not $r.Failed) 'resolve-installer locates the single ResearchReader_0.1.0_x64-setup.exe'
    if ($r.Failed) { Show-OutputExcerpt $r.Output }
    $o = Read-OutputFile $out
    Assert-That ($o['installer_filename'] -eq $ExpectedInstallerName) 'resolve-installer outputs installer_filename'
    Assert-That ($o['installer_sha256'] -ceq $ResolveSha) 'resolve-installer outputs the correct SHA-256'
    Assert-That ($o['installer_size'] -eq [string](Get-Item -LiteralPath $ResolveInstaller).Length) 'resolve-installer outputs the correct byte size'

    $out = New-EmptyFile (Join-Path $WorkRoot 'out-resolve-wrongversion.txt')
    Clear-TrackedEnv
    Set-TrackedEnv @{ APP_VERSION = '0.2.0'; GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile }
    $r = Invoke-ReleaseScript -ScriptName 'resolve-installer.ps1' -Arguments @{ SearchDirectory = $ResolveDir }
    Assert-That $r.Failed 'resolve-installer refuses an installer whose filename does not match the expected version'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output }

    # -----------------------------------------------------------------------
    # 3. assert-signature.ps1
    # -----------------------------------------------------------------------
    Show-Case 'assert-signature.ps1'
    $out = New-EmptyFile (Join-Path $WorkRoot 'out-assert-unsigned.txt')
    Clear-TrackedEnv
    Set-TrackedEnv @{ GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile }
    $r = Invoke-ReleaseScript -ScriptName 'assert-signature.ps1' -Arguments @{ Path = $ResolveInstaller; ExpectedStatus = 'unsigned' }
    Assert-That (-not $r.Failed) 'assert-signature accepts the local installer when ExpectedStatus=unsigned'
    if ($r.Failed) { Show-OutputExcerpt $r.Output }
    $o = Read-OutputFile $out
    Assert-That ($o['authenticode_status'] -eq 'NotSigned') 'assert-signature reports authenticode_status=NotSigned'

    Clear-TrackedEnv
    Set-TrackedEnv @{ GITHUB_OUTPUT = (New-EmptyFile (Join-Path $WorkRoot 'out-assert-signed.txt')); GITHUB_STEP_SUMMARY = $summaryFile }
    $r = Invoke-ReleaseScript -ScriptName 'assert-signature.ps1' -Arguments @{ Path = $ResolveInstaller; ExpectedStatus = 'signed' }
    Assert-That $r.Failed 'assert-signature refuses an unsigned PE when ExpectedStatus=signed'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output }

    # -----------------------------------------------------------------------
    # 4. stage-release-assets.ps1
    # -----------------------------------------------------------------------
    Show-Case 'stage-release-assets.ps1'
    $StageRoot = Join-Path $WorkRoot 'stage'
    $Incoming = Join-Path $StageRoot 'incoming'
    $AssetsDir = Join-Path $StageRoot 'release-assets'
    New-Item -ItemType Directory -Path $Incoming -Force | Out-Null
    Copy-Item -LiteralPath $InstallerFixture -Destination (Join-Path $Incoming $ExpectedInstallerName)

    $out = New-EmptyFile (Join-Path $WorkRoot 'out-stage.txt')
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; RELEASE_TAG = 'v0.1.0'; APP_VERSION = '0.1.0'; RELEASE_COMMIT = $Commit
        SIGNING_MODE = 'none'; EXPECTED_FILENAME = $ExpectedInstallerName
        NODE_VERSION = 'v24.16.0'; NPM_VERSION = '11.13.0'; RUSTC_VERSION = 'rustc 1.101.0 (selftest)'; CARGO_VERSION = 'cargo 1.101.0 (selftest)'
        GITHUB_RUN_ID = '9876543210'; GITHUB_RUN_ATTEMPT = '1'; GITHUB_RUN_NUMBER = '7'; GITHUB_WORKFLOW = 'Release'
        GITHUB_EVENT_NAME = 'push'; GITHUB_REF = 'refs/tags/v0.1.0'; GITHUB_SHA = $Commit; GITHUB_SERVER_URL = 'https://github.com'
        RUNNER_OS = 'Windows'; RUNNER_ARCH = 'X64'; ImageOS = 'win25'; ImageVersion = '20261201.1'; RUNNER_NAME = 'GitHub Actions 7'
        RUNNER_ENVIRONMENT = 'github-hosted'
        GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'stage-release-assets.ps1' -Arguments @{ IncomingDirectory = $Incoming; OutputDirectory = $AssetsDir; RepoRoot = $FakeRepo }
    Assert-That (-not $r.Failed) 'stage-release-assets stages the installer, SHA256SUMS.txt and release-provenance.json'
    if ($r.Failed) { Show-OutputExcerpt $r.Output }
    if (-not $r.Failed) {
        $assetNames = @(Get-ChildItem -LiteralPath $AssetsDir -File | Sort-Object Name | ForEach-Object { $_.Name })
        Assert-That ($assetNames.Count -eq 3) 'release-assets contains exactly three files'
        Assert-That ($assetNames -contains $ExpectedInstallerName) 'release-assets contains the installer'
        Assert-That ($assetNames -contains 'SHA256SUMS.txt') 'release-assets contains SHA256SUMS.txt'
        Assert-That ($assetNames -contains 'release-provenance.json') 'release-assets contains release-provenance.json'

        $provenancePath = Join-Path $AssetsDir 'release-provenance.json'
        $provenanceRaw = [System.IO.File]::ReadAllText($provenancePath, $Utf8NoBom)
        $provenance = $provenanceRaw | ConvertFrom-Json
        $stagedInstaller = Join-Path $AssetsDir $ExpectedInstallerName
        $stagedSha = (Get-FileHash -LiteralPath $stagedInstaller -Algorithm SHA256).Hash.ToLowerInvariant()
        $stagedSize = (Get-Item -LiteralPath $stagedInstaller).Length
        Assert-That ($stagedSha -ceq $ResolveSha) 'staged installer is byte-identical to the fixture (same SHA-256)'
        Assert-That ($provenance.schema_version -eq 1) 'provenance.schema_version=1'
        Assert-That ($provenance.project -eq 'ResearchReader') 'provenance.project=ResearchReader'
        Assert-That ($provenance.repository -eq 'example/researchreader') 'provenance.repository is recorded'
        Assert-That ($provenance.tag -eq 'v0.1.0' -and $provenance.version -eq '0.1.0') 'provenance tag/version recorded'
        Assert-That ($provenance.commit -ceq $Commit) 'provenance.commit equals the fixture commit'
        Assert-That ($provenance.signing_status -eq 'unsigned') 'provenance.signing_status=unsigned without SignPath'
        Assert-That ($provenance.signing_method -eq 'none') 'provenance.signing_method=none without SignPath'
        Assert-That ($provenance.signing.authenticode_status -eq 'NotSigned') 'provenance records the real Authenticode status (NotSigned)'
        Assert-That ($provenance.signing.verification_command -eq 'Get-AuthenticodeSignature') 'provenance records the verification command'
        Assert-That ($provenance.installer.filename -eq $ExpectedInstallerName) 'provenance.installer.filename is correct'
        Assert-That ($provenance.installer.sha256 -ceq $stagedSha) 'provenance.installer.sha256 matches the staged installer'
        Assert-That ([long]$provenance.installer.size_bytes -eq [long]$stagedSize) 'provenance.installer.size_bytes matches'
        Assert-That ($provenance.workflow.path -eq '.github/workflows/release.yml') 'provenance.workflow.path is the release workflow'
        Assert-That ($provenance.workflow.name -eq 'Release') 'provenance.workflow.name=Release'
        Assert-That ([string]$provenance.workflow.run_id -eq '9876543210') 'provenance.workflow.run_id recorded'
        Assert-That ([string]$provenance.workflow.run_attempt -eq '1') 'provenance.workflow.run_attempt recorded'
        Assert-That ([string]$provenance.workflow.run_number -eq '7') 'provenance.workflow.run_number recorded'
        Assert-That ($provenance.workflow.run_url -eq 'https://github.com/example/researchreader/actions/runs/9876543210') 'provenance.workflow.run_url recorded'
        Assert-That ($provenance.workflow.event -eq 'push' -and $provenance.workflow.ref -eq 'refs/tags/v0.1.0' -and $provenance.workflow.sha -ceq $Commit) 'provenance.workflow event/ref/sha are consistent with the tag push'
        Assert-That ($provenance.builder.os -eq 'Windows') 'provenance.builder.os=Windows'
        Assert-That ($provenance.builder.image -eq 'win25 20261201.1') 'provenance.builder.image records ImageOS + ImageVersion'
        Assert-That ($provenance.builder.arch -eq 'X64') 'provenance.builder.arch=X64'
        Assert-That ($provenance.builder.node -eq 'v24.16.0' -and $provenance.builder.npm -eq '11.13.0') 'provenance.builder node/npm recorded'
        Assert-That ($provenance.builder.rustc -eq 'rustc 1.101.0 (selftest)' -and $provenance.builder.cargo -eq 'cargo 1.101.0 (selftest)') 'provenance.builder rustc/cargo recorded'
        Assert-That ($provenance.builder.tauri_action -eq 'tauri-apps/tauri-action@v1') 'provenance.builder.tauri_action recorded'
        Assert-That ($provenance.builder.runner -eq 'GitHub Actions 7' -and $provenance.builder.environment -eq 'github-hosted') 'provenance.builder runner/environment recorded'

        $sumsPath = Join-Path $AssetsDir 'SHA256SUMS.txt'
        $sumsRaw = [System.IO.File]::ReadAllText($sumsPath, $Utf8NoBom)
        $sumsLines = @($sumsRaw -split "`n" | Where-Object { $_ -ne '' })
        Assert-That ($sumsLines.Count -eq 2) 'SHA256SUMS.txt has exactly two entries'
        Assert-That ($sumsLines[0] -ceq "$stagedSha  $ExpectedInstallerName") 'SHA256SUMS line 1 = "<installer sha>  <installer name>"'
        $provenanceSha = (Get-FileHash -LiteralPath $provenancePath -Algorithm SHA256).Hash.ToLowerInvariant()
        Assert-That ($sumsLines[1] -ceq "$provenanceSha  release-provenance.json") 'SHA256SUMS line 2 = "<provenance sha>  release-provenance.json"'
        Assert-That ($sumsRaw.EndsWith("`n") -and -not $sumsRaw.Contains("`r")) 'SHA256SUMS.txt uses LF line endings with a trailing newline'
        $sumsBytes = [System.IO.File]::ReadAllBytes($sumsPath)
        $hasBom = ($sumsBytes.Length -ge 3 -and $sumsBytes[0] -eq 0xEF -and $sumsBytes[1] -eq 0xBB -and $sumsBytes[2] -eq 0xBF)
        Assert-That (-not $hasBom) 'SHA256SUMS.txt has no UTF-8 BOM'
        $provBytes = [System.IO.File]::ReadAllBytes($provenancePath)
        $provBom = ($provBytes.Length -ge 3 -and $provBytes[0] -eq 0xEF -and $provBytes[1] -eq 0xBB -and $provBytes[2] -eq 0xBF)
        Assert-That (-not $provBom) 'release-provenance.json has no UTF-8 BOM'

        $so = Read-OutputFile $out
        Assert-That ($so['installer_filename'] -eq $ExpectedInstallerName) 'stage output installer_filename'
        Assert-That ($so['installer_sha256'] -ceq $stagedSha) 'stage output installer_sha256'
        Assert-That ($so['signing_status'] -eq 'unsigned') 'stage output signing_status=unsigned'
    }

    # -----------------------------------------------------------------------
    # 5. verify-release.ps1 in offline -AssetsDirectory mode
    # -----------------------------------------------------------------------
    Show-Case 'verify-release.ps1: offline verification of the staged assets (must pass)'
    $out = New-EmptyFile (Join-Path $WorkRoot 'out-verify-pass.txt')
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; RELEASE_TAG = 'v0.1.0'; GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'verify-release.ps1' -Arguments @{ RepoRoot = $FakeRepo; Repository = 'example/researchreader'; Tag = 'v0.1.0'; AssetsDirectory = $AssetsDir }
    Assert-That (-not $r.Failed) 'verify-release passes for the genuine staged asset set'
    if ($r.Failed) { Show-OutputExcerpt $r.Output 3000 }
    $o = Read-OutputFile $out
    Assert-That ($o['signing_status'] -eq 'unsigned') 'verify-release reports signing_status=unsigned'
    Assert-That ($o['installer_filename'] -eq $ExpectedInstallerName) 'verify-release reports the installer filename'
    Assert-That ($r.Output -match 'Release verification PASSED') 'verify-release prints a PASSED line'

    Show-Case 'verify-release.ps1: tampered installer must fail'
    $TamperedInstallerDir = Copy-Assets -Source $AssetsDir -Name 'tampered-installer'
    [System.IO.File]::AppendAllText((Join-Path $TamperedInstallerDir $ExpectedInstallerName), 'tampered', $Utf8NoBom)
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; RELEASE_TAG = 'v0.1.0'
        GITHUB_OUTPUT = (New-EmptyFile (Join-Path $WorkRoot 'out-verify-tampered.txt')); GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'verify-release.ps1' -Arguments @{ RepoRoot = $FakeRepo; Repository = 'example/researchreader'; Tag = 'v0.1.0'; AssetsDirectory = $TamperedInstallerDir }
    Assert-That $r.Failed 'verify-release fails when the installer bytes were modified after staging'
    Assert-That ($r.Output -match 'SHA-256|SHA256|mismatch') 'tamper failure mentions a SHA-256/size mismatch'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output 3000 }

    Show-Case 'verify-release.ps1: forged signing_status=signed on an unsigned installer must fail'
    $ForgedDir = Copy-Assets -Source $AssetsDir -Name 'forged-signed'
    $forgedProvenancePath = Join-Path $ForgedDir 'release-provenance.json'
    $forged = [System.IO.File]::ReadAllText($forgedProvenancePath, $Utf8NoBom) | ConvertFrom-Json
    $forged.signing_status = 'signed'
    $forged.signing_method = 'signpath'
    $forged.signing.authenticode_status = 'Valid'
    $forgedRaw = (((($forged | ConvertTo-Json -Depth 20) -replace "`r`n", "`n").TrimEnd()) + "`n")
    [System.IO.File]::WriteAllText($forgedProvenancePath, $forgedRaw, $Utf8NoBom)
    $forgedSha = (Get-FileHash -LiteralPath $forgedProvenancePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $forgedSumsPath = Join-Path $ForgedDir 'SHA256SUMS.txt'
    $forgedSums = @([System.IO.File]::ReadAllText($forgedSumsPath, $Utf8NoBom) -split "`n" | Where-Object { $_ -ne '' })
    $forgedSums = @($forgedSums | ForEach-Object {
            if ($_ -match '  release-provenance\.json$') { "$forgedSha  release-provenance.json" } else { $_ }
        })
    [System.IO.File]::WriteAllText($forgedSumsPath, (($forgedSums -join "`n") + "`n"), $Utf8NoBom)
    Clear-TrackedEnv
    Set-TrackedEnv @{
        GITHUB_REPOSITORY = 'example/researchreader'; RELEASE_TAG = 'v0.1.0'
        GITHUB_OUTPUT = (New-EmptyFile (Join-Path $WorkRoot 'out-verify-forged.txt')); GITHUB_STEP_SUMMARY = $summaryFile
    }
    $r = Invoke-ReleaseScript -ScriptName 'verify-release.ps1' -Arguments @{ RepoRoot = $FakeRepo; Repository = 'example/researchreader'; Tag = 'v0.1.0'; AssetsDirectory = $ForgedDir }
    Assert-That $r.Failed 'verify-release fails when provenance claims signed/signpath but the PE is NotSigned'
    Assert-That ($r.Output -match 'signed|signature|Authenticode|NotSigned|Valid') 'forged-signature failure mentions the signature policy'
    if (-not $r.Failed) { Show-OutputExcerpt $r.Output 3000 }

    # -----------------------------------------------------------------------
    # 6. SignPath artifact configuration XML
    # -----------------------------------------------------------------------
    Show-Case 'signpath-artifact-configuration.xml'
    $xmlPath = Join-Path $PSScriptRoot 'signpath-artifact-configuration.xml'
    Assert-That (Test-Path -LiteralPath $xmlPath -PathType Leaf) 'signpath-artifact-configuration.xml exists'
    try {
        [xml]$xmlDoc = [System.IO.File]::ReadAllText($xmlPath, $Utf8NoBom)
        Assert-That ($xmlDoc.DocumentElement.LocalName -eq 'artifact-configuration') 'XML root element is <artifact-configuration>'
        Assert-That ($xmlDoc.DocumentElement.NamespaceURI -eq 'http://signpath.io/artifact-configuration/v1') 'XML root uses the SignPath artifact-configuration namespace'
        $zipNode = $xmlDoc.SelectSingleNode('//*[local-name()="zip-file"]')
        Assert-That ($null -ne $zipNode) 'XML declares a ZIP artifact root (<zip-file>) for the default actions/upload-artifact ZIP'
        $peNode = $xmlDoc.SelectSingleNode('//*[local-name()="pe-file"]')
        Assert-That ($null -ne $peNode) 'XML declares a <pe-file> inside the archive'
        $pePath = ''
        if ($null -ne $peNode) { $pePath = [string]$peNode.GetAttribute('path') }
        Assert-That ($pePath -eq 'ResearchReader_*_x64-setup.exe') 'pe-file path is ResearchReader_*_x64-setup.exe'
        Assert-That ($null -ne $xmlDoc.SelectSingleNode('//*[local-name()="authenticode-sign"]')) 'XML requests <authenticode-sign/> for the installer'
        $paramNode = $xmlDoc.SelectSingleNode('//*[local-name()="parameters"]/*[local-name()="parameter" and @name="version"]')
        Assert-That ($null -ne $paramNode) 'XML declares the version parameter for Foundation metadata restrictions'
        if ($null -ne $paramNode) { Assert-That ([string]$paramNode.GetAttribute('required') -eq 'true') 'version parameter is required' }
        Assert-That ($null -ne $peNode -and [string]$peNode.GetAttribute('product-name') -eq 'ResearchReader') 'pe-file enforces product-name ResearchReader'
        Assert-That ($null -ne $peNode -and [string]$peNode.GetAttribute('product-version') -eq '${version}') 'pe-file enforces product-version ${version}'
        Assert-That ($null -ne $peNode -and [string]$peNode.GetAttribute('file-version') -eq '${version}') 'pe-file enforces file-version ${version}'
        $patternRegex = '^' + ([regex]::Escape($pePath) -replace '\\\*', '.*') + '$'
        Assert-That ($ExpectedInstallerName -match $patternRegex) "wildcard '$pePath' matches the actual installer filename '$ExpectedInstallerName'"
    }
    catch {
        Add-Fail ("signpath-artifact-configuration.xml could not be parsed: " + $_.Exception.Message)
    }

    # -----------------------------------------------------------------------
    # 7. toolchain-versions.ps1 (needs rustc + cargo on PATH)
    # -----------------------------------------------------------------------
    Show-Case 'toolchain-versions.ps1'
    $haveRust = ($null -ne (Get-Command rustc -ErrorAction SilentlyContinue)) -and ($null -ne (Get-Command cargo -ErrorAction SilentlyContinue))
    if ($haveRust) {
        $out = New-EmptyFile (Join-Path $WorkRoot 'out-toolchain.txt')
        Clear-TrackedEnv
        Set-TrackedEnv @{ GITHUB_OUTPUT = $out; GITHUB_STEP_SUMMARY = $summaryFile }
        $r = Invoke-ReleaseScript -ScriptName 'toolchain-versions.ps1' -Arguments @{ WorkingDirectory = (Join-Path $RepoRoot 'app') }
        Assert-That (-not $r.Failed) 'toolchain-versions.ps1 succeeds when node, npm, rustc and cargo are available'
        if ($r.Failed) { Show-OutputExcerpt $r.Output }
        if (-not $r.Failed) {
            $o = Read-OutputFile $out
            Assert-That ($o['node'] -match '^v\d+\.') 'toolchain output node starts with v'
            Assert-That ($o['npm'] -match '^\d+\.') 'toolchain output npm looks like a version'
            Assert-That ($o['rustc'] -match '^rustc \d+\.') 'toolchain output rustc looks like "rustc x.y.z ..."'
            Assert-That ($o['cargo'] -match '^cargo \d+\.') 'toolchain output cargo looks like "cargo x.y.z ..."'
        }
    }
    else {
        Add-Skip 'toolchain-versions.ps1 not executed: rustc/cargo are not on PATH on this machine (GitHub windows-latest has them).'
    }
}
catch {
    Add-Fail ("Unexpected harness error: " + $_.Exception.Message + " @ " + $_.ScriptStackTrace)
    Show-OutputExcerpt ($_ | Out-String) 2000
}
finally {
    Restore-TrackedEnv
    $passedAll = ($script:FailureMessages.Count -eq 0)
    if ($passedAll) { $exitCode = 0 } else { $exitCode = 1 }

    Write-Host ''
    Write-Host ('=' * 72)
    if ($passedAll) { Write-Host ("SELFTEST RESULT: PASS ({0} checks passed, {1} skipped)" -f $script:PassCount, $script:SkipMessages.Count) -ForegroundColor Green }
    else { Write-Host ("SELFTEST RESULT: FAIL ({0} checks passed, {1} failed, {2} skipped)" -f $script:PassCount, $script:FailureMessages.Count, $script:SkipMessages.Count) -ForegroundColor Red }
    if ($script:FailureMessages.Count -gt 0) {
        foreach ($failure in $script:FailureMessages) { Write-Host "  - $failure" -ForegroundColor Red }
    }
    Write-Host ('=' * 72)

    if (-not [string]::IsNullOrWhiteSpace($ReportPath)) {
        $summary = [ordered]@{
            script            = 'app/scripts/release/test-release-scripts.ps1'
            generated_at      = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture)
            result            = $(if ($passedAll) { 'pass' } else { 'fail' })
            passed            = $script:PassCount
            failed            = $script:FailureMessages.Count
            skipped           = @($script:SkipMessages)
            failures          = @($script:FailureMessages)
            fixture_installer = $InstallerFixture
            fixture_sha256    = (Get-FileHash -LiteralPath $InstallerFixture -Algorithm SHA256).Hash.ToLowerInvariant()
            git_commit        = $(if ($null -ne $Commit) { $Commit } else { '' })
            scope_note        = 'Offline checks only. GitHub API, gh attestation verify, actions/attest, SignPath signing and gh release edit were NOT exercised.'
        }
        try {
            $dir = Split-Path -Parent $ReportPath
            if (-not [string]::IsNullOrWhiteSpace($dir) -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
            [System.IO.File]::WriteAllText($ReportPath, (($summary | ConvertTo-Json -Depth 8) + "`n"), $Utf8NoBom)
            Write-Host "Report written to $ReportPath"
        }
        catch {
            Write-Host "Could not write report: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    if (-not $KeepWorkDirectory) {
        try {
            if (Test-Path -LiteralPath $WorkRoot) { Remove-Item -LiteralPath $WorkRoot -Recurse -Force -ErrorAction Stop }
        }
        catch {
            Write-Host "Could not remove temporary directory '$WorkRoot': $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    else {
        Write-Host "Work directory kept: $WorkRoot"
    }
}
exit $exitCode
