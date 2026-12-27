<#
.SYNOPSIS
    Create a clearly-labelled LOCAL SELF-SIGNED preview copy of the v0.8 delivery.

.DESCRIPTION
    NOT a trusted code signature and NOT a replacement for SignPath / a commercial
    certificate. This helper:
      * creates (or reuses) a self-signed code-signing certificate in
        Cert:\CurrentUser\My (subject "CN=ReadLadder Local Preview");
      * uses the Windows SDK signtool.exe to sign a COPY of the unsigned installer
        and the ReadLadder.exe inside a COPY of the portable zip;
      * writes the signed copies, the public .cer, SHA256SUMS.txt, a Chinese
        explanation (自签名说明.md) and a JSON evidence file.
    The unsigned primary delivery in delivery\v0.8 (files, SHA256SUMS.txt, README)
    is never modified, and the certificate is NOT imported into any trusted store.

    Run AFTER package-v08.ps1 and the runtime probe. Self-signed preview copies are
    for local integrity checks only: Windows will report the signer chain as
    untrusted (Get-AuthenticodeSignature Status is not Valid).
#>
[CmdletBinding()]
param(
    [string]$RepoRoot = '',
    [string]$DeliveryDirectory = '',
    [string]$OutputDirectory = '',
    [string]$EvidenceFile = '',
    [string]$CertSubject = 'CN=ReadLadder Local Preview',
    [switch]$FreshCertificate
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'release-common.ps1')

if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
if (-not $DeliveryDirectory) { $DeliveryDirectory = Join-Path $RepoRoot 'delivery\v0.8' }
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $DeliveryDirectory 'self-signed-preview' }
if (-not $EvidenceFile) { $EvidenceFile = Join-Path $RepoRoot 'docs\evidence\v0.8-ui\package\selfsigned-preview-evidence.json' }
if (-not (Test-Path -LiteralPath $DeliveryDirectory -PathType Container)) { Fail "Delivery directory not found: $DeliveryDirectory" }
$DeliveryDirectory = (Resolve-Path -LiteralPath $DeliveryDirectory).Path
if ((Split-Path -Leaf $OutputDirectory) -ne 'self-signed-preview') { Fail "Refusing to clean an output directory whose leaf is not 'self-signed-preview': $OutputDirectory" }
if (Test-Path -LiteralPath $OutputDirectory) { Remove-Item -LiteralPath $OutputDirectory -Recurse -Force }
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null

$generatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$versions = Get-ProjectVersions -RepoRoot $RepoRoot
$version = [string]$versions.PackageVersion
if (($versions.TauriVersion -ne $version) -or ($versions.CargoVersion -ne $version)) { Fail 'Version fields disagree; run package-v08.ps1 first.' }

Write-Section 'Step 1/6: validate the unsigned primary delivery'
$installerName = "ReadLadder_${version}_x64-setup.exe"
$portableName = "ReadLadder_${version}_x64-portable.zip"
$installerPath = Join-Path $DeliveryDirectory $installerName
$portablePath = Join-Path $DeliveryDirectory $portableName
$primarySumsPath = Join-Path $DeliveryDirectory 'SHA256SUMS.txt'
foreach ($required in @($installerPath, $portablePath, $primarySumsPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { Fail "Missing unsigned primary delivery artifact: $required" }
}
$installerSha = Get-FileSha256 -Path $installerPath
$portableSha = Get-FileSha256 -Path $portablePath
$installerBytes = [long](Get-Item -LiteralPath $installerPath).Length
$portableBytes = [long](Get-Item -LiteralPath $portablePath).Length
$primarySums = @{}
foreach ($line in ((Read-Utf8Text -Path $primarySumsPath) -split "`r?`n")) {
    if ($line -match '^([0-9a-f]{64})  (.+)$') { $primarySums[$Matches[2]] = $Matches[1] }
}
if ($primarySums[$installerName] -ne $installerSha) { Fail 'Primary delivery SHA256SUMS.txt does not match the unsigned installer.' }
if ($primarySums[$portableName] -ne $portableSha) { Fail 'Primary delivery SHA256SUMS.txt does not match the unsigned portable zip.' }
Write-Ok ("unsigned installer : {0} ({1} bytes) sha256={2}" -f $installerName, $installerBytes, $installerSha)
Write-Ok ("unsigned portable  : {0} ({1} bytes) sha256={2}" -f $portableName, $portableBytes, $portableSha)

# Safety: record the primary delivery hashes; they must be unchanged at the end.
$primaryBefore = @{}
foreach ($f in @(Get-ChildItem -LiteralPath $DeliveryDirectory -File)) { $primaryBefore[$f.Name] = Get-FileSha256 -Path $f.FullName }

Write-Section 'Step 2/6: locate or create the local self-signed certificate'
$signtool = $null
$signtoolCandidates = @(
    'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe'
)
foreach ($candidate in $signtoolCandidates) { if (Test-Path -LiteralPath $candidate) { $signtool = $candidate; break } }
if (-not $signtool) {
    $found = @(Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue | Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } | Select-Object -First 1)
    if ($found.Count -gt 0) { $signtool = $found[0].FullName }
}
if (-not $signtool) { Fail 'signtool.exe was not found in the Windows SDK.' }

$cert = $null
if (-not $FreshCertificate) {
    $candidates = @(Get-ChildItem 'Cert:\CurrentUser\My' -CodeSigningCert -ErrorAction SilentlyContinue |
        Where-Object { $_.Subject -eq $CertSubject -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date).AddDays(7) } |
        Sort-Object NotAfter -Descending)
    if ($candidates.Count -gt 0) { $cert = $candidates[0]; Write-Info ("reusing certificate {0} (thumbprint {1})" -f $cert.Subject, $cert.Thumbprint) }
}
if ($null -eq $cert) {
    $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $CertSubject -FriendlyName 'ReadLadder Local Preview (self-signed, not trusted)' -CertStoreLocation 'Cert:\CurrentUser\My' -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -NotAfter (Get-Date).AddDays(180) -KeyExportPolicy Exportable
    Write-Ok ("created self-signed certificate {0} (thumbprint {1})" -f $cert.Subject, $cert.Thumbprint)
}
if (-not $cert.HasPrivateKey) { Fail 'The self-signed certificate has no private key and cannot sign.' }

$certFileName = 'ReadLadder-Local-Preview.cer'
$certPath = Join-Path $OutputDirectory $certFileName
Export-Certificate -Cert $cert -FilePath $certPath -Type CERT | Out-Null
$certSha = Get-FileSha256 -Path $certPath
$certBytes = [long](Get-Item -LiteralPath $certPath).Length
Write-Ok ("exported public certificate: {0} ({1} bytes) sha256={2}" -f $certFileName, $certBytes, $certSha)

function Invoke-SignTool {
    param([string]$Path, [string]$Description)
    $arguments = @('sign', '/fd', 'SHA256', '/sha1', $cert.Thumbprint, '/d', $Description, $Path)
    $result = Invoke-Native -FilePath $signtool -Arguments $arguments
    if ($result.ExitCode -ne 0) { Fail ("signtool sign failed (exit {0}) for {1}: {2}" -f $result.ExitCode, (Split-Path -Leaf $Path), $result.Text) }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Fail "signtool reported success but the signed file is missing: $Path" }
    Write-Ok ("signtool signed: {0}" -f (Split-Path -Leaf $Path))
}

Write-Section 'Step 3/6: sign a copy of the installer'
$signedInstallerName = "ReadLadder_${version}_x64-setup-selfsigned.exe"
$signedInstallerPath = Join-Path $OutputDirectory $signedInstallerName
Copy-Item -LiteralPath $installerPath -Destination $signedInstallerPath -Force
Invoke-SignTool -Path $signedInstallerPath -Description 'ReadLadder Local Preview installer (self-signed, not trusted)'
$signedInstallerSha = Get-FileSha256 -Path $signedInstallerPath
$signedInstallerBytes = [long](Get-Item -LiteralPath $signedInstallerPath).Length
$installerSig = Get-AuthenticodeRecord -Path $signedInstallerPath
if ($installerSig.status -eq 'NotSigned') { Fail 'The signed installer copy still reports Authenticode NotSigned.' }
if ($installerSig.signer_subject -ne $cert.Subject) { Fail ("Signed installer signer subject '{0}' does not equal the expected certificate subject." -f $installerSig.signer_subject) }
if ($installerSig.signer_thumbprint -ne ([string]$cert.Thumbprint).ToUpperInvariant()) { Fail 'Signed installer thumbprint does not match the self-signed certificate.' }
Write-Info ("installer Authenticode: status={0}; signer={1}" -f $installerSig.status, $installerSig.signer_subject)

Write-Section 'Step 4/6: sign ReadLadder.exe and rebuild the portable zip copy'
$exeName = 'ReadLadder.exe'
$workDir = Join-Path $env:TEMP ("rr-selfsign-portable-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $workDir | Out-Null
$signedZipName = "ReadLadder_${version}_x64-portable-selfsigned.zip"
$signedZipPath = Join-Path $OutputDirectory $signedZipName
$signedExeSha = ''
$signedExeBytes = 0
try {
    Expand-Archive -LiteralPath $portablePath -DestinationPath $workDir -Force
    $exePath = Join-Path $workDir $exeName
    if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) { Fail "Portable zip did not contain the expected $exeName." }
    $portableNotePath = Join-Path $workDir 'PORTABLE-README.txt'
    if (Test-Path -LiteralPath $portableNotePath -PathType Leaf) {
        $note = Read-Utf8Text -Path $portableNotePath
        $oldLine = 'This executable is UNSIGNED (Authenticode NotSigned) - Windows SmartScreen may warn.'
        $newLine = 'This LOCAL SELF-SIGNED PREVIEW copy of ReadLadder.exe is signed with a self-signed certificate (CN=ReadLadder Local Preview). Windows does not trust this certificate by default, so prompts may still warn. This is NOT a trusted signature - see the self-signed-preview explanation (README in the delivery).'
        if ($note.Contains($oldLine)) { $note = $note.Replace($oldLine, $newLine) } else { $note = $note.TrimEnd() + "`r`n" + $newLine + "`r`n" }
        Write-Utf8TextNoBom -Path $portableNotePath -Text $note
    } else {
        Fail 'Portable zip did not contain PORTABLE-README.txt.'
    }
    Invoke-SignTool -Path $exePath -Description 'ReadLadder Local Preview portable exe (self-signed, not trusted)'
    $signedExeSha = Get-FileSha256 -Path $exePath
    $signedExeBytes = [long](Get-Item -LiteralPath $exePath).Length
    $exeSig = Get-AuthenticodeRecord -Path $exePath
    if ($exeSig.status -eq 'NotSigned') { Fail 'The signed portable exe still reports Authenticode NotSigned.' }
    if ($exeSig.signer_subject -ne $cert.Subject) { Fail 'Signed portable exe signer subject does not equal the expected certificate subject.' }
    if ($exeSig.signer_thumbprint -ne ([string]$cert.Thumbprint).ToUpperInvariant()) { Fail 'Signed portable exe thumbprint does not match the self-signed certificate.' }
    if (Test-Path -LiteralPath $signedZipPath) { Remove-Item -LiteralPath $signedZipPath -Force }
    Compress-Archive -Path (Join-Path $workDir '*') -DestinationPath $signedZipPath -CompressionLevel Optimal
} finally {
    if (Test-Path -LiteralPath $workDir) { Remove-Item -LiteralPath $workDir -Recurse -Force }
}
if (-not (Test-Path -LiteralPath $signedZipPath -PathType Leaf)) { Fail 'The self-signed portable zip was not created.' }
$signedZipSha = Get-FileSha256 -Path $signedZipPath
$signedZipBytes = [long](Get-Item -LiteralPath $signedZipPath).Length

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipEntryRecords = @()
$zip = [System.IO.Compression.ZipFile]::OpenRead($signedZipPath)
try {
    foreach ($entry in $zip.Entries) { $zipEntryRecords += [ordered]@{ name = $entry.FullName; bytes = [long]$entry.Length } }
} finally { $zip.Dispose() }
$zipEntryNames = @($zipEntryRecords | ForEach-Object { $_.name })
if ($zipEntryNames -notcontains $exeName) { Fail 'Self-signed portable zip does not contain ReadLadder.exe.' }
if ($zipEntryNames -notcontains 'PORTABLE-README.txt') { Fail 'Self-signed portable zip does not contain PORTABLE-README.txt.' }
Write-Ok ("signed portable zip : {0} ({1} bytes) sha256={2}" -f $signedZipName, $signedZipBytes, $signedZipSha)
Write-Ok ("signed exe in zip   : {0} ({1} bytes) sha256={2}" -f $exeName, $signedExeBytes, $signedExeSha)

Write-Section 'Step 5/6: write SHA256SUMS.txt and the Chinese explanation'
$selfSignedSumsPath = Join-Path $OutputDirectory 'SHA256SUMS.txt'
$selfSignedSumsText = @(
    ("{0}  {1}" -f $signedInstallerSha, $signedInstallerName),
    ("{0}  {1}" -f $signedZipSha, $signedZipName),
    ("{0}  {1}" -f $certSha, $certFileName)
) -join "`n"
$selfSignedSumsText = $selfSignedSumsText + "`n"
Write-Utf8TextNoBom -Path $selfSignedSumsPath -Text $selfSignedSumsText

$docName = '自签名说明.md'
$docPath = Join-Path $OutputDirectory $docName
$docTemplatePath = Join-Path $PSScriptRoot 'selfsigned-preview-readme.md'
if (-not (Test-Path -LiteralPath $docTemplatePath -PathType Leaf)) { Fail "Missing self-signed README template: $docTemplatePath" }
$docText = Read-Utf8Text -Path $docTemplatePath
$docTokens = [ordered]@{
    '{{VERSION}}' = $version
    '{{GENERATED_AT}}' = $generatedAt
    '{{SUBJECT}}' = [string]$cert.Subject
    '{{THUMBPRINT}}' = ([string]$cert.Thumbprint).ToUpperInvariant()
    '{{NOT_BEFORE}}' = $cert.NotBefore.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    '{{NOT_AFTER}}' = $cert.NotAfter.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    '{{CERT_SHA256}}' = $certSha
    '{{CERT_FILE}}' = $certFileName
    '{{CERT_FILE_SHA256}}' = $certSha
    '{{INSTALLER_NAME}}' = $signedInstallerName
    '{{INSTALLER_SHA256}}' = $signedInstallerSha
    '{{INSTALLER_BYTES}}' = [string]$signedInstallerBytes
    '{{ZIP_NAME}}' = $signedZipName
    '{{ZIP_SHA256}}' = $signedZipSha
    '{{ZIP_BYTES}}' = [string]$signedZipBytes
    '{{EXE_NAME}}' = $exeName
    '{{EXE_SHA256}}' = $signedExeSha
}
foreach ($token in $docTokens.Keys) { $docText = $docText.Replace([string]$token, [string]$docTokens[$token]) }
$leftover = [regex]::Match($docText, '\{\{[A-Z0-9_]+\}\}')
if ($leftover.Success) { Fail ("Self-signed explanation still has an unreplaced token: {0}" -f $leftover.Value) }
Write-Utf8TextNoBom -Path $docPath -Text $docText
$docSha = Get-FileSha256 -Path $docPath
$docBytes = [long](Get-Item -LiteralPath $docPath).Length
$sumsSha = Get-FileSha256 -Path $selfSignedSumsPath
$sumsBytes = [long](Get-Item -LiteralPath $selfSignedSumsPath).Length
Write-Ok ("wrote {0} ({1} bytes) sha256={2}" -f $docName, $docBytes, $docSha)
Write-Ok ("wrote SHA256SUMS.txt ({0} bytes, 3 lines)" -f $sumsBytes)

Write-Section 'Step 6/6: write evidence JSON and verify the primary delivery is untouched'
$primaryUnchanged = $true
foreach ($name in $primaryBefore.Keys) {
    $now = Get-FileSha256 -Path (Join-Path $DeliveryDirectory $name)
    if ($now -ne $primaryBefore[$name]) { $primaryUnchanged = $false; Fail "The unsigned primary delivery file changed unexpectedly: $name" }
}
$currentPrimaryFiles = @(Get-ChildItem -LiteralPath $DeliveryDirectory -File | ForEach-Object { $_.Name })
$checks = @(
    [ordered]@{ id = 'primary_delivery_hashes_match'; passed = $true; detail = 'Unsigned installer and portable zip match delivery\v0.8\SHA256SUMS.txt' },
    [ordered]@{ id = 'self_signed_certificate_created_or_reused'; passed = $true; detail = ("{0} thumbprint={1}" -f $cert.Subject, $cert.Thumbprint) },
    [ordered]@{ id = 'installer_signed_copy_authenticode_present'; passed = ($installerSig.status -ne 'NotSigned'); detail = ("status={0}; signer={1}" -f $installerSig.status, $installerSig.signer_subject) },
    [ordered]@{ id = 'portable_exe_signed_authenticode_present'; passed = ($exeSig.status -ne 'NotSigned'); detail = ("status={0}; signer={1}" -f $exeSig.status, $exeSig.signer_subject) },
    [ordered]@{ id = 'signed_signer_matches_self_signed_certificate'; passed = $true; detail = 'subject and thumbprint match CN=ReadLadder Local Preview' },
    [ordered]@{ id = 'self_signed_not_trusted_reported'; passed = ($installerSig.status -ne 'Valid'); detail = ("Authenticode status is '{0}' (expected untrusted chain, NOT Valid)" -f $installerSig.status) },
    [ordered]@{ id = 'portable_zip_rebuilt_with_signed_exe'; passed = $true; detail = ("entries: {0}" -f ($zipEntryRecords | ForEach-Object { "{0} ({1})" -f $_.name, $_.bytes }) -join ', ') },
    [ordered]@{ id = 'SHA256SUMS_written'; passed = $true; detail = ("3 lines; installer, zip, certificate; sha256={0}" -f $sumsSha) },
    [ordered]@{ id = 'self_signed_explanation_written'; passed = $true; detail = ("{0} ({1} bytes, sha256={2})" -f $docName, $docBytes, $docSha) },
    [ordered]@{ id = 'unsigned_primary_delivery_untouched'; passed = $primaryUnchanged; detail = 'all unsigned primary delivery files unchanged after self-signed copy creation' }
)
foreach ($check in $checks) { if (-not $check.passed) { Fail ("Self-signed check failed: {0} - {1}" -f $check.id, $check.detail) } }

$notRun = @(
    'No trusted code signing: no SignPath, no commercial certificate; this is a local self-signed preview copy only.',
    'The self-signed certificate was NOT imported into Cert:\CurrentUser\Root or TrustedPublisher; Windows trust state remains untrusted (Get-AuthenticodeSignature Status is not Valid).',
    'No timestamping / RFC3161 countersignature was applied.',
    'Did not open/run the signed installer; did not install or uninstall; no clean-VM test; no SmartScreen reputation test.',
    'No GitHub Release upload; no GitHub artifact attestation for this local copy.'
)
$evidence = [ordered]@{
    kind = 'v0.8-local-selfsigned-preview'
    generated_at = $generatedAt
    status = 'self-signed-untrusted-preview'
    trusted = $false
    trust_note = 'Local self-signed certificate only; Windows does not trust it. NOT a trusted code signature and NOT SignPath. For local integrity checks only.'
    certificate = [ordered]@{
        subject = [string]$cert.Subject
        thumbprint_sha1 = ([string]$cert.Thumbprint).ToUpperInvariant()
        serial_number = [string]$cert.SerialNumber
        not_before_utc = $cert.NotBefore.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        not_after_utc = $cert.NotAfter.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        key_algorithm = 'RSA'
        key_length = 3072
        signature_hash = 'SHA256'
        cert_store = 'Cert:\CurrentUser\My'
        trusted_store_imported = $false
        exported_public_certificate = $certFileName
        exported_public_certificate_sha256 = $certSha
    }
    signer = [ordered]@{
        subject = $installerSig.signer_subject
        thumbprint_sha1 = $installerSig.signer_thumbprint
        not_before_utc = $installerSig.signer_not_before
        not_after_utc = $installerSig.signer_not_after
        timestamp_subject = $installerSig.timestamp_subject
    }
    artifacts = [ordered]@{
        installer = [ordered]@{
            filename = $signedInstallerName
            delivery_path = ('delivery/v0.8/self-signed-preview/' + $signedInstallerName)
            bytes = $signedInstallerBytes
            sha256 = $signedInstallerSha
            authenticode = $installerSig
        }
        portable_zip = [ordered]@{
            filename = $signedZipName
            delivery_path = ('delivery/v0.8/self-signed-preview/' + $signedZipName)
            bytes = $signedZipBytes
            sha256 = $signedZipSha
            entries = $zipEntryRecords
            inner_exe = [ordered]@{
                filename = $exeName
                bytes = $signedExeBytes
                sha256 = $signedExeSha
                authenticode = $exeSig
            }
            portable_readme_updated = $true
        }
        certificate_file = [ordered]@{
            filename = $certFileName
            delivery_path = ('delivery/v0.8/self-signed-preview/' + $certFileName)
            bytes = $certBytes
            sha256 = $certSha
        }
        sha256sums = [ordered]@{
            filename = 'SHA256SUMS.txt'
            delivery_path = 'delivery/v0.8/self-signed-preview/SHA256SUMS.txt'
            bytes = $sumsBytes
            sha256 = $sumsSha
            lines = 3
        }
        explanation = [ordered]@{
            filename = $docName
            delivery_path = ('delivery/v0.8/self-signed-preview/' + $docName)
            bytes = $docBytes
            sha256 = $docSha
        }
    }
    unsigned_primary_delivery = [ordered]@{
        installer_filename = $installerName
        installer_sha256 = $installerSha
        portable_zip_filename = $portableName
        portable_zip_sha256 = $portableSha
        primary_files_unchanged = $primaryUnchanged
    }
    tooling = [ordered]@{
        signtool = $signtool
        signtool_arguments = 'sign /fd SHA256 /sha1 <thumbprint> /d <description> <file>'
        certificate_creation = 'New-SelfSignedCertificate -Type CodeSigningCert -Subject CN=ReadLadder Local Preview -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256'
        no_timestamp = $true
    }
    checks = $checks
    not_run = $notRun
}
$evidenceDir = Split-Path -Parent $EvidenceFile
if (-not (Test-Path -LiteralPath $evidenceDir -PathType Container)) { New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null }
Write-Utf8TextNoBom -Path $EvidenceFile -Text (($evidence | ConvertTo-Json -Depth 16) + "`n")
Write-Ok ("evidence: {0} ({1} bytes)" -f $EvidenceFile, (Get-Item -LiteralPath $EvidenceFile).Length)

Write-Section 'Summary'
Write-Info ("Self-signed preview directory: {0}" -f $OutputDirectory)
Write-Info ("Installer: {0} ({1} bytes) sha256={2}" -f $signedInstallerName, $signedInstallerBytes, $signedInstallerSha)
Write-Info ("Portable : {0} ({1} bytes) sha256={2}" -f $signedZipName, $signedZipBytes, $signedZipSha)
Write-Info ("Cert     : {0} sha256={1}; Subject={2}; Thumbprint={3}" -f $certFileName, $certSha, $cert.Subject, $cert.Thumbprint)
Write-Info ("Authenticode (installer): {0} - {1}" -f $installerSig.status, $installerSig.status_message)
Write-Info 'TRUSTED? NO. Self-signed local preview only; Windows does not trust the certificate; formal trusted signing is still pending.'
Write-Host 'SELF-SIGNED PREVIEW: PASS'
exit 0
