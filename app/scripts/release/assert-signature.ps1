#requires -Version 5.1
<#
.SYNOPSIS
    Enforce the Authenticode signature contract on the release installer.

.DESCRIPTION
    Wraps Get-AuthenticodeSignature through the shared Assert-SignaturePolicy helper:
      * -ExpectedStatus signed   -> Status must be Valid and the signer certificate
                                   subject must match -ExpectedSignerPattern
                                   (default: SignPath Foundation).
      * -ExpectedStatus unsigned -> Status must be NotSigned.
    Any other status (HashMismatch, NotTrusted, UnknownError, ...) fails.

    Used after the SignPath job (installed copy of the signed artifact) and by the
    finalize/verify stages (release copy). Exits non-zero on any violation.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][ValidateSet('signed', 'unsigned')][string]$ExpectedStatus,
    [string]$ExpectedSignerPattern = 'SignPath Foundation'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Fail "Installer not found: $Path" }
$installerPath = (Resolve-Path -LiteralPath $Path).Path
$name = [System.IO.Path]::GetFileName($installerPath)

Write-Section "Authenticode policy check: $name"
Write-Info "Expected status: $ExpectedStatus"

$record = Assert-SignaturePolicy -Path $installerPath -ExpectedStatus $ExpectedStatus -ExpectedSignerPattern $ExpectedSignerPattern

Set-GitHubOutput -Name 'authenticode_status' -Value $record.status
if ($null -ne $record.signer_subject) { Set-GitHubOutput -Name 'signer_subject' -Value ([string]$record.signer_subject) }
if ($null -ne $record.signer_thumbprint) { Set-GitHubOutput -Name 'signer_thumbprint' -Value ([string]$record.signer_thumbprint) }

if ($ExpectedStatus -eq 'signed') {
    Write-Ok "Valid Authenticode signature; signer: $($record.signer_subject)"
    Write-Info "Signer thumbprint: $($record.signer_thumbprint)"
    if ($record.timestamp_subject) { Write-Info "RFC 3161 timestamp signer: $($record.timestamp_subject)" }
} else {
    Write-Ok 'Installer is unsigned (Get-AuthenticodeSignature: NotSigned) - release provenance will say signing_status=unsigned.'
}

Add-GitHubStepSummary -Lines @(
    "### Authenticode check ($name)",
    '',
    "| Field | Value |",
    "| --- | --- |",
    "| Expected status | ``$ExpectedStatus`` |",
    "| Get-AuthenticodeSignature status | ``$($record.status)`` |",
    "| Signer subject | $($record.signer_subject) |",
    "| Signer thumbprint | $($record.signer_thumbprint) |",
    "| Timestamp signer | $($record.timestamp_subject) |",
    ''
)
