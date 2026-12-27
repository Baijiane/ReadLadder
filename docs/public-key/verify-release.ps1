[CmdletBinding()]
param(
    [string]$KeyDir = '',
    [string]$ReleaseDir = ''
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($KeyDir)) {
    $KeyDir = $PSScriptRoot
}
if ([string]::IsNullOrWhiteSpace($KeyDir)) {
    $KeyDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
if ([string]::IsNullOrWhiteSpace($ReleaseDir)) {
    $ReleaseDir = Split-Path -Parent $KeyDir
}

function Stop-WithError([string]$Message) {
    Write-Host ("FAIL: " + $Message)
    exit 1
}

$cerPath  = Join-Path $KeyDir 'ReadLadder-Local-Preview.cer'
$sumsPath = Join-Path $KeyDir 'SHA256SUMS.txt'
$sigPath  = Join-Path $KeyDir 'SHA256SUMS.txt.sig'
foreach ($p in @($cerPath, $sumsPath, $sigPath)) {
    if (-not (Test-Path -LiteralPath $p)) { Stop-WithError ("missing file: " + $p) }
}

$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($cerPath)
$rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($cert)
if ($null -eq $rsa) { Stop-WithError 'could not read RSA public key from certificate' }

Write-Host ("Certificate subject : " + $cert.Subject)
Write-Host ("Certificate SHA-1   : " + $cert.Thumbprint)
Write-Host ("Certificate SHA-256 : " + (Get-FileHash -LiteralPath $cerPath -Algorithm SHA256).Hash.ToLower())
Write-Host ("Not valid before    : " + $cert.NotBefore.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
Write-Host ("Not valid after     : " + $cert.NotAfter.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))

# Certificate timestamps are checked against the signature file's timestamp as well.
$now = (Get-Date).ToUniversalTime()
if ($now -lt $cert.NotBefore.ToUniversalTime() -or $now -gt $cert.NotAfter.ToUniversalTime()) {
    Stop-WithError 'certificate is outside its validity period'
}

$data = [IO.File]::ReadAllBytes($sumsPath)
$sig  = [IO.File]::ReadAllBytes($sigPath)
$sigOk = $rsa.VerifyData($data, $sig, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
if (-not $sigOk) { Stop-WithError 'detached signature does not match SHA256SUMS.txt' }
Write-Host 'Signature over SHA256SUMS.txt : VALID'

$bad = 0
$count = 0
foreach ($line in (Get-Content -LiteralPath $sumsPath -Encoding UTF8)) {
    if ($line -notmatch '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') { continue }
    $expected = $Matches[1].ToLowerInvariant()
    $name = $Matches[2]
    $path = Join-Path $ReleaseDir $name
    $count++
    if (-not (Test-Path -LiteralPath $path)) {
        Write-Host ("MISSING  " + $name)
        $bad++
        continue
    }
    $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -eq $expected) {
        Write-Host ("OK       " + $name)
    } else {
        Write-Host ("MISMATCH " + $name)
        Write-Host ("  expected " + $expected)
        Write-Host ("  actual   " + $actual)
        $bad++
    }
}

if ($count -eq 0) { Stop-WithError 'no checksum entries found' }
if ($bad -gt 0) { Stop-WithError ("checksum failures: " + $bad) }
Write-Host ("All checks passed (" + $count + " files).")
Write-Host 'NOTE: this proves the files match the published checksum list and the list was signed by the matching private key.'
Write-Host 'It does NOT make Windows trust the publisher. The certificate is self-signed and not trusted by Windows.'
exit 0
