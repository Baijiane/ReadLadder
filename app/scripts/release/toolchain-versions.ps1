<#
.SYNOPSIS
    Records the toolchain versions used by the build job.

.DESCRIPTION
    Emits step outputs `node`, `npm`, `rustc` and `cargo` for the `build` job.
    finalize passes them to stage-release-assets.ps1 so that release-provenance.json
    describes the toolchain that actually built the installer, not the toolchain of
    a later job's runner.

    Windows PowerShell 5.1 compatible. Used by .github/workflows/release.yml with
    `shell: powershell`.

.PARAMETER WorkingDirectory
    Optional directory to run the commands from (the workflow passes `app` so npm
    resolves the project's toolchain).
#>
[CmdletBinding()]
param(
    [string]$WorkingDirectory = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'release-common.ps1')

$changedLocation = $false
if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
    if (-not (Test-Path -LiteralPath $WorkingDirectory -PathType Container)) {
        Fail "WorkingDirectory does not exist: $WorkingDirectory"
    }
    Push-Location -LiteralPath $WorkingDirectory
    $changedLocation = $true
}

try {
    Write-Section 'Build toolchain versions'
    $record = [ordered]@{}
    foreach ($tool in @(
            [pscustomobject]@{ Name = 'node'; FilePath = 'node'; Arguments = @('--version') },
            [pscustomobject]@{ Name = 'npm'; FilePath = 'npm'; Arguments = @('--version') },
            [pscustomobject]@{ Name = 'rustc'; FilePath = 'rustc'; Arguments = @('--version') },
            [pscustomobject]@{ Name = 'cargo'; FilePath = 'cargo'; Arguments = @('--version') }
        )) {
        $result = Invoke-Native -FilePath $tool.FilePath -Arguments $tool.Arguments
        if ($result.ExitCode -ne 0) {
            Fail "'$($tool.FilePath) $($tool.Arguments -join ' ')' failed with exit $($result.ExitCode): $($result.Text)"
        }
        $value = (($result.Lines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) -join ' ').Trim()
        if ([string]::IsNullOrWhiteSpace($value)) {
            Fail "'$($tool.FilePath)' did not report a version."
        }
        if ($value.Contains("`n") -or $value.Contains("`r")) {
            Fail "Version output for '$($tool.FilePath)' spanned multiple lines; refusing to write it to GITHUB_OUTPUT."
        }
        $record[$tool.Name] = $value
        Set-GitHubOutput -Name $tool.Name -Value $value
        Write-Info ("{0,-5} {1}" -f ($tool.Name + ':'), $value)
    }

    Add-GitHubStepSummary -Lines @(
        '### Build toolchain (recorded for provenance)',
        '',
        '| Tool | Version |',
        '| --- | --- |',
        "| Node.js | ``$($record['node'])`` |",
        "| npm | ``$($record['npm'])`` |",
        "| rustc | ``$($record['rustc'])`` |",
        "| cargo | ``$($record['cargo'])`` |",
        ''
    )
    Write-Ok 'Toolchain versions recorded as step outputs (node, npm, rustc, cargo).'
}
finally {
    if ($changedLocation) { Pop-Location }
}
