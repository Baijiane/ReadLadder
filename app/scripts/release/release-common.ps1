#requires -Version 5.1
<#
.SYNOPSIS
    Shared helpers for the ResearchReader GitHub release scripts.

.DESCRIPTION
    Dot-sourced by every script in app/scripts/release. The helpers deliberately
    stick to Windows PowerShell 5.1 (the shell used on the windows-latest
    GitHub-hosted runner) and avoid ConvertFrom-Json -Depth, ternary operators,
    null-coalescing and other PowerShell 7 only syntax.

    All scripts are meant to be run from the repository root (the workflow does
    `Set-Location` on GITHUB_WORKSPACE first) and accept an explicit -RepoRoot
    override for local testing.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {
    # Some hosts do not allow changing the console encoding; output is ASCII anyway.
}

# UTF-8 without BOM. .NET 4.x defaults to UTF-8 with a BOM for Set-Content/Out-File,
# which would leak a BOM into SHA256SUMS.txt and break the strict shasum parser.
$script:ReleaseUtf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:ReleaseSha256 = [System.Security.Cryptography.SHA256]::Create()

function Write-Section {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ''
    Write-Host "== $Message =="
}

function Write-Info {
    param([string]$Message = '')
    Write-Host "   $Message"
}

function Write-Ok {
    param([string]$Message)
    Write-Host "   [OK] $Message"
}

function Fail {
    <#
    .SYNOPSIS
        Abort the script with a GitHub Actions error annotation and a non-zero exit.
    #>
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host "::error::$Message"
    throw [System.InvalidOperationException]::new($Message)
}

function Get-EnvString {
    <#
    .SYNOPSIS
        Read an environment variable. Missing/blank values fail unless -AllowMissing
        is passed, in which case an empty string is returned.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [switch]$AllowMissing
    )
    $value = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrWhiteSpace($value)) {
        if ($AllowMissing) { return '' }
        Fail "Required environment variable '$Name' is not set or is empty."
    }
    return [string]$value
}

function Set-GitHubOutput {
    <#
    .SYNOPSIS
        Append name=value to $GITHUB_OUTPUT (no-op outside Actions).
        Refuses values containing newlines so a misbehaving tool cannot inject
        additional outputs.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][AllowEmptyString()][AllowNull()][string]$Value
    )
    if ([string]::IsNullOrEmpty($env:GITHUB_OUTPUT)) { return }
    $clean = if ($null -eq $Value) { '' } else { [string]$Value }
    if ($clean -match "[`r`n]") {
        Fail "Refusing to write GitHub output '$Name': the value contains a newline."
    }
    [System.IO.File]::AppendAllText($env:GITHUB_OUTPUT, "$Name=$clean`n", $script:ReleaseUtf8NoBom)
}

function Add-GitHubStepSummary {
    <#
    .SYNOPSIS
        Append markdown lines to $GITHUB_STEP_SUMMARY (no-op outside Actions).
    #>
    param([string[]]$Lines = @())
    if ([string]::IsNullOrEmpty($env:GITHUB_STEP_SUMMARY)) { return }
    $text = (($Lines -join "`n") + "`n")
    [System.IO.File]::AppendAllText($env:GITHUB_STEP_SUMMARY, $text, $script:ReleaseUtf8NoBom)
}

function Invoke-Native {
    <#
    .SYNOPSIS
        Run an external executable and capture output + exit code without letting
        stderr turn into a terminating error (Windows PowerShell 5.1 behaviour).
    #>
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    if ($null -eq (Get-Command -Name $FilePath -ErrorAction SilentlyContinue)) {
        Fail "Required executable '$FilePath' was not found on PATH."
    }
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $lines = @()
    $exitCode = 0
    try {
        $lines = @(& $FilePath @Arguments 2>&1 | ForEach-Object { [string]$_ })
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    if ($null -eq $exitCode) { $exitCode = 0 }
    return [pscustomobject]@{
        ExitCode = [int]$exitCode
        Lines    = $lines
        Text     = ($lines -join "`n")
    }
}

function Invoke-Git {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string[]]$GitArgs
    )
    return Invoke-Native -FilePath 'git' -Arguments (@('-C', $RepoRoot) + $GitArgs)
}

function Read-Utf8Text {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Fail "File not found: $Path" }
    return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Write-Utf8TextNoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text
    )
    [System.IO.File]::WriteAllText($Path, $Text, $script:ReleaseUtf8NoBom)
}

function Read-JsonFile {
    param([Parameter(Mandatory = $true)][string]$Path)
    $text = Read-Utf8Text -Path $Path
    try {
        return ($text | ConvertFrom-Json)
    } catch {
        Fail "File '$Path' is not valid JSON: $($_.Exception.Message)"
    }
}

function Get-JsonProp {
    <#
    .SYNOPSIS
        Read a required property from a PSCustomObject produced by ConvertFrom-Json.
        Missing properties fail loudly (under StrictMode they would otherwise throw a
        less helpful PropertyNotFoundException).
    #>
    param(
        [AllowNull()]$Object,
        [Parameter(Mandatory = $true)][string]$Name,
        [string]$Context = 'JSON object'
    )
    if ($null -eq $Object) { Fail "$Context is null; required property '$Name' is missing." }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { Fail "$Context is missing required property '$Name'." }
    return $property.Value
}

function Get-RequiredValue {
    <#
    .SYNOPSIS
        Walk a dotted path through a JSON object and return the value even if null.
        Throws when any intermediate object or the final property is missing.
    #>
    param(
        [AllowNull()]$Root,
        [Parameter(Mandatory = $true)][string]$Path,
        [string]$Context = 'release-provenance.json'
    )
    $current = $Root
    foreach ($part in $Path.Split('.')) {
        $current = Get-JsonProp -Object $current -Name $part -Context "$Context ($Path)"
    }
    return $current
}

function Get-RequiredString {
    param(
        [AllowNull()]$Root,
        [Parameter(Mandatory = $true)][string]$Path,
        [string]$Context = 'release-provenance.json'
    )
    $value = Get-RequiredValue -Root $Root -Path $Path -Context $Context
    if (-not ($value -is [string]) -or [string]::IsNullOrWhiteSpace($value)) {
        Fail "$Context.$Path must be a non-empty string."
    }
    return [string]$value
}

function Get-RequiredInt {
    param(
        [AllowNull()]$Root,
        [Parameter(Mandatory = $true)][string]$Path,
        [string]$Context = 'release-provenance.json'
    )
    $value = Get-RequiredValue -Root $Root -Path $Path -Context $Context
    if ($null -eq $value -or $value -is [string] -or $value -is [bool]) {
        Fail "$Context.$Path must be a number."
    }
    try {
        return [long]$value
    } catch {
        Fail "$Context.$Path must be an integer: $($_.Exception.Message)"
    }
}

function Get-FileSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Fail "File not found while hashing: $Path" }
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $hash = $script:ReleaseSha256.ComputeHash($stream)
    } finally {
        $stream.Dispose()
    }
    return ([System.BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
}

function Get-ProjectVersions {
    <#
    .SYNOPSIS
        Read the three version declarations that must agree for a release:
        app/package.json, app/src-tauri/tauri.conf.json and the [package] table
        of app/src-tauri/Cargo.toml (the Cargo.toml may contain other version keys,
        so the [package] table is isolated first).
    #>
    param([Parameter(Mandatory = $true)][string]$RepoRoot)
    $packagePath = Join-Path $RepoRoot 'app\package.json'
    $tauriConfigPath = Join-Path $RepoRoot 'app\src-tauri\tauri.conf.json'
    $cargoPath = Join-Path $RepoRoot 'app\src-tauri\Cargo.toml'
    foreach ($path in @($packagePath, $tauriConfigPath, $cargoPath)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { Fail "Required file not found: $path" }
    }
    $package = Read-JsonFile -Path $packagePath
    $tauriConfig = Read-JsonFile -Path $tauriConfigPath
    $cargoText = Read-Utf8Text -Path $cargoPath
    $packageSection = [regex]::Match($cargoText, '(?ms)^\[package\]\s*\r?\n(.*?)(?=^\[|\z)')
    if (-not $packageSection.Success) { Fail "Could not find a [package] section in $cargoPath." }
    $cargoVersionMatch = [regex]::Match($packageSection.Groups[1].Value, '(?m)^version\s*=\s*"([^"]+)"')
    if (-not $cargoVersionMatch.Success) { Fail "Could not determine the [package] version in $cargoPath." }
    return [pscustomobject]@{
        PackageVersion = [string](Get-JsonProp -Object $package -Name 'version' -Context 'app/package.json')
        TauriVersion   = [string](Get-JsonProp -Object $tauriConfig -Name 'version' -Context 'app/src-tauri/tauri.conf.json')
        CargoVersion   = [string]$cargoVersionMatch.Groups[1].Value
        ProductName    = [string](Get-JsonProp -Object $tauriConfig -Name 'productName' -Context 'app/src-tauri/tauri.conf.json')
        Identifier     = [string](Get-JsonProp -Object $tauriConfig -Name 'identifier' -Context 'app/src-tauri/tauri.conf.json')
    }
}

function Get-SigningMode {
    <#
    .SYNOPSIS
        Classify the SignPath configuration as all-present ("signpath") or
        all-absent ("none"). A partial configuration is an error: silently
        falling back to an unsigned release when an operator expected signing
        would be worse than failing the run.
    #>
    $required = @(
        'SIGNPATH_API_TOKEN',
        'SIGNPATH_ORGANIZATION_ID',
        'SIGNPATH_PROJECT_SLUG',
        'SIGNPATH_SIGNING_POLICY_SLUG',
        'SIGNPATH_ARTIFACT_CONFIGURATION_SLUG'
    )
    $missing = @()
    $configured = 0
    foreach ($name in $required) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ([string]::IsNullOrWhiteSpace($value)) { $missing += $name } else { $configured++ }
    }
    if ($configured -eq 0) { return 'none' }
    if ($missing.Count -eq 0) { return 'signpath' }
    Fail ("Incomplete SignPath configuration: some settings are present but these are missing: " + ($missing -join ', ') + ". Configure all of SIGNPATH_API_TOKEN (secret) and the four SIGNPATH_* repository variables, or none of them for an unsigned release.")
}

function Get-AuthenticodeRecord {
    <#
    .SYNOPSIS
        Return a JSON-friendly snapshot of Get-AuthenticodeSignature for an installer.
        Status is the localized enum name ("Valid", "NotSigned", "HashMismatch", ...).
    #>
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Fail "Installer not found for signature inspection: $Path" }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $certificate = $signature.SignerCertificate
    $timestampCertificate = $null
    $timestampProperty = $signature.PSObject.Properties['TimeStamperCertificate']
    if ($null -ne $timestampProperty -and $null -ne $timestampProperty.Value) {
        $timestampCertificate = $timestampProperty.Value
    }
    $record = [ordered]@{
        status             = $signature.Status.ToString()
        status_message     = [string]$signature.StatusMessage
        signer_subject     = $null
        signer_thumbprint  = $null
        signer_not_before  = $null
        signer_not_after   = $null
        timestamp_subject  = $null
        timestamp_thumbprint = $null
    }
    if ($null -ne $certificate) {
        $record.signer_subject = [string]$certificate.Subject
        $record.signer_thumbprint = ([string]$certificate.Thumbprint).ToUpperInvariant()
        try { $record.signer_not_before = $certificate.NotBefore.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } catch { }
        try { $record.signer_not_after = $certificate.NotAfter.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } catch { }
    }
    if ($null -ne $timestampCertificate) {
        $record.timestamp_subject = [string]$timestampCertificate.Subject
        $record.timestamp_thumbprint = ([string]$timestampCertificate.Thumbprint).ToUpperInvariant()
    }
    return [pscustomobject]$record
}

function Assert-SignaturePolicy {
    <#
    .SYNOPSIS
        Enforce the signing contract:
          signed   -> Get-AuthenticodeSignature Status == Valid and the signer
                      subject names SignPath Foundation (the OSS certificate subject
                      currently used by SignPath Foundation is
                      "CN=SIGNPATH FOUNDATION, O=SIGNPATH FOUNDATION, C=US").
          unsigned -> Status == NotSigned.
        Any other status (HashMismatch, NotTrusted, UnknownError, ...) always fails.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][ValidateSet('signed', 'unsigned')][string]$ExpectedStatus,
        [string]$ExpectedSignerPattern = 'SignPath Foundation'
    )
    $record = Get-AuthenticodeRecord -Path $Path
    $name = [System.IO.Path]::GetFileName($Path)
    if ($ExpectedStatus -eq 'signed') {
        if ($record.status -ne 'Valid') {
            Fail "Expected a VALID Authenticode signature on '$name' but Get-AuthenticodeSignature reported '$($record.status)' ($($record.status_message)). Do not mark the release signed until this passes."
        }
        if ([string]::IsNullOrWhiteSpace($record.signer_subject)) {
            Fail "Authenticode reports a valid signature on '$name' but no signer certificate subject could be read."
        }
        if ($record.signer_subject -notmatch $ExpectedSignerPattern) {
            Fail "The signer subject '$($record.signer_subject)' on '$name' does not match the expected SignPath Foundation identity pattern '$ExpectedSignerPattern'."
        }
    } else {
        if ($record.status -ne 'NotSigned') {
            Fail "Expected an UNSIGNED installer ('$name', Authenticode NotSigned) but Get-AuthenticodeSignature reported '$($record.status)' with signer '$($record.signer_subject)'. Refusing to claim signing_status=unsigned."
        }
    }
    return $record
}

function Get-GitHubToken {
    $token = [Environment]::GetEnvironmentVariable('GH_TOKEN')
    if ([string]::IsNullOrWhiteSpace($token)) { $token = [Environment]::GetEnvironmentVariable('GITHUB_TOKEN') }
    if ([string]::IsNullOrWhiteSpace($token)) { Fail 'Neither GH_TOKEN nor GITHUB_TOKEN is set; cannot authenticate to the GitHub API.' }
    return [string]$token
}

function Get-GitHubReleaseList {
    <#
    .SYNOPSIS
        List every release in a repository using the REST API (includes drafts for
        tokens with write access). Uses `gh api --paginate --slurp` so pagination
        is not hand-rolled. Does NOT rely on `gh release download`, which is
        documented to work on published releases and can miss drafts.
    #>
    param([Parameter(Mandatory = $true)][string]$Repository)
    $result = Invoke-Native -FilePath 'gh' -Arguments @('api', '--paginate', '--slurp', "repos/$Repository/releases?per_page=100")
    if ($result.ExitCode -ne 0) {
        Fail "Could not list releases for '$Repository' (gh exit $($result.ExitCode)): $($result.Text)"
    }
    if ([string]::IsNullOrWhiteSpace($result.Text)) { return @() }
    try {
        $pages = $result.Text | ConvertFrom-Json
    } catch {
        Fail "gh returned invalid JSON while listing releases for '$Repository': $($_.Exception.Message)"
    }
    $all = New-Object System.Collections.ArrayList
    foreach ($page in @($pages)) {
        if ($null -eq $page) { continue }
        foreach ($release in @($page)) {
            if ($null -eq $release) { continue }
            [void]$all.Add($release)
        }
    }
    return $all.ToArray()
}

function Get-GitHubReleaseById {
    param(
        [Parameter(Mandatory = $true)][string]$Repository,
        [Parameter(Mandatory = $true)][long]$ReleaseId
    )
    $result = Invoke-Native -FilePath 'gh' -Arguments @('api', "repos/$Repository/releases/$ReleaseId")
    if ($result.ExitCode -ne 0) {
        Fail "Could not read release $ReleaseId in '$Repository': $($result.Text)"
    }
    try {
        return ($result.Text | ConvertFrom-Json)
    } catch {
        Fail "gh returned invalid JSON for release $ReleaseId in '$Repository': $($_.Exception.Message)"
    }
}

function Find-ReleaseByTag {
    <#
    .SYNOPSIS
        Resolve the single release for a tag. Drafts are preferred; an already
        published release is only accepted with -AllowPublished (publish-only
        retries), never during the build path.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Repository,
        [Parameter(Mandatory = $true)][string]$Tag,
        [switch]$AllowPublished
    )
    $matching = @(Get-GitHubReleaseList -Repository $Repository | Where-Object { $_.tag_name -ceq $Tag })
    if ($matching.Count -eq 0) { Fail "No release exists for tag '$Tag' in '$Repository'. Run the build flow first (tag push or workflow_dispatch with publish=false)." }
    if ($matching.Count -gt 1) { Fail "Expected exactly one release for tag '$Tag' but found $($matching.Count)." }
    $release = $matching[0]
    if (($release.draft -ne $true) -and (-not $AllowPublished)) {
        Fail "Release '$Tag' is already published. Build/verify refused to touch a public release; bump the version and tag instead, or use publish=true to verify/retry an already published release."
    }
    return $release
}
