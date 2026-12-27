#requires -Version 5.1
<#
.SYNOPSIS
    Locate the single NSIS installer .exe produced by the tauri-action build.

.DESCRIPTION
    Prefers the build artifacts reported by tauri-action (`artifactPaths` output is
    a JSON array of absolute paths). Falls back to scanning the NSIS bundle
    directory (app/src-tauri/target/release/bundle/nsis) when the output is empty
    or does not contain the installer - for example if an upstream action changes
    output formatting.

    Fails unless exactly one file matches ResearchReader_<version>_<arch>-setup.exe.
    Writes step outputs: installer_path, installer_filename, installer_sha256, installer_size.
#>
[CmdletBinding()]
param(
    [string]$ArtifactPathsJson = '',
    [string]$SearchDirectory = '',
    [string]$RepoRoot = '',
    [string]$Version = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

if ([string]::IsNullOrWhiteSpace($RepoRoot)) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path

if ([string]::IsNullOrWhiteSpace($ArtifactPathsJson)) {
    $ArtifactPathsJson = Get-EnvString -Name 'ARTIFACT_PATHS_JSON' -AllowMissing
}
if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = Get-EnvString -Name 'APP_VERSION' -AllowMissing
}
if ([string]::IsNullOrWhiteSpace($Version)) {
    $Version = (Get-ProjectVersions -RepoRoot $RepoRoot).PackageVersion
}
if ([string]::IsNullOrWhiteSpace($SearchDirectory)) {
    $SearchDirectory = Join-Path $RepoRoot 'app\src-tauri\target\release\bundle\nsis'
}

Write-Section 'Resolve installer from build artifacts'
Write-Info "Expected version: $Version"

$candidates = New-Object System.Collections.ArrayList
$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

function Add-Candidate {
    param([string]$CandidatePath)
    $full = [System.IO.Path]::GetFullPath($CandidatePath)
    if ($seen.Add($full)) { [void]$candidates.Add($full) }
}

if (-not [string]::IsNullOrWhiteSpace($ArtifactPathsJson)) {
    $parsed = $null
    try {
        $parsed = $ArtifactPathsJson | ConvertFrom-Json
    } catch {
        Write-Info "Note: artifactPaths output is not valid JSON ($($_.Exception.Message)); falling back to directory scan."
    }
    if ($null -ne $parsed) {
        foreach ($entry in @($parsed)) {
            if ($null -eq $entry) { continue }
            $candidate = [string]$entry
            if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
            if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
                Write-Info "Note: tauri-action reported a path that does not exist: $candidate"
                continue
            }
            if ([System.IO.Path]::GetExtension($candidate) -ine '.exe') { continue }
            $name = [System.IO.Path]::GetFileName($candidate)
            if ($name -cmatch '^ResearchReader_.*-setup\.exe$') { Add-Candidate -CandidatePath $candidate }
        }
    }
}

if ($candidates.Count -eq 0) {
    Write-Info "No installer found in tauri-action artifactPaths; scanning '$SearchDirectory'."
    if (Test-Path -LiteralPath $SearchDirectory -PathType Container) {
        foreach ($file in @(Get-ChildItem -LiteralPath $SearchDirectory -Recurse -File -Filter '*-setup.exe')) {
            Add-Candidate -CandidatePath $file.FullName
        }
    } else {
        Write-Info "Search directory does not exist: $SearchDirectory"
    }
}

if ($candidates.Count -eq 0) {
    Fail "No NSIS installer (*-setup.exe) was found in tauri-action outputs or in '$SearchDirectory'. Check the 'build' job log (did `npm run tauri build` produce bundle/nsis/ResearchReader_${Version}_x64-setup.exe?)."
}
if ($candidates.Count -gt 1) {
    Fail ("Expected exactly one installer but found $($candidates.Count): " + ($candidates -join '; ') + '. Remove stale build output or narrow the artifact list.')
}

$installerPath = $candidates[0]
$filename = [System.IO.Path]::GetFileName($installerPath)
$expectedPattern = '^ResearchReader_' + [regex]::Escape($Version) + '_[A-Za-z0-9]+-setup\.exe$'
if ($filename -cnotmatch $expectedPattern) {
    Fail "Installer filename '$filename' does not match '$expectedPattern'. Check app version and the tauri NSIS bundle naming."
}

$sha256 = Get-FileSha256 -Path $installerPath
$size = (Get-Item -LiteralPath $installerPath).Length

Set-GitHubOutput -Name 'installer_path' -Value $installerPath
Set-GitHubOutput -Name 'installer_filename' -Value $filename
Set-GitHubOutput -Name 'installer_sha256' -Value $sha256
Set-GitHubOutput -Name 'installer_size' -Value ([string]$size)

Add-GitHubStepSummary -Lines @(
    '### Installer resolved',
    '',
    "- **File:** ``$filename``",
    "- **Size:** $size bytes",
    "- **SHA-256:** ``$sha256``",
    ''
)

Write-Ok "Installer: $filename"
Write-Info "Path: $installerPath"
Write-Info "Size: $size bytes"
Write-Info "SHA-256: $sha256"
