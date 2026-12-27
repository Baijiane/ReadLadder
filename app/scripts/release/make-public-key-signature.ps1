$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
while ($root -and -not (Test-Path -LiteralPath (Join-Path $root 'delivery'))) {
    $root = Split-Path -Parent $root
}
if (-not $root) { throw 'workspace root (with delivery/) not found' }
$delivery = Join-Path $root 'delivery\v0.8'
$out = Join-Path $delivery 'public-key'
New-Item -ItemType Directory -Force -Path $out | Out-Null

$thumb = '5D1D140116D62EF4C2E19B70F8186E4010A524D6'
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object { $_.Thumbprint -eq $thumb } | Select-Object -First 1
if (-not $cert -or -not $cert.HasPrivateKey) { throw 'self-signed cert with private key not found' }

$cerPath = Join-Path $out 'ReadLadder-Local-Preview.cer'
[IO.File]::WriteAllBytes($cerPath, $cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))

$sumsSrc = Join-Path $delivery 'SHA256SUMS.txt'
$sumsDst = Join-Path $out 'SHA256SUMS.txt'
Copy-Item -LiteralPath $sumsSrc -Destination $sumsDst -Force
$data = [IO.File]::ReadAllBytes($sumsDst)

$rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
$sig = $rsa.SignData($data, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
$sigPath = Join-Path $out 'SHA256SUMS.txt.sig'
[IO.File]::WriteAllBytes($sigPath, $sig)

$cerSha = (Get-FileHash -LiteralPath $cerPath -Algorithm SHA256).Hash.ToLower()
$sumsSha = (Get-FileHash -LiteralPath $sumsDst -Algorithm SHA256).Hash.ToLower()
$sigSha = (Get-FileHash -LiteralPath $sigPath -Algorithm SHA256).Hash.ToLower()
$meta = [ordered]@{
  generated_at_utc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  subject = $cert.Subject
  certificate_sha1_thumbprint = $cert.Thumbprint
  certificate_sha256 = $cerSha
  valid_not_before_utc = $cert.NotBefore.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  valid_not_after_utc = $cert.NotAfter.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  algorithm = 'RSA-3072 / SHA-256 / PKCS#1 v1.5 detached signature'
  signed_file = 'SHA256SUMS.txt'
  signed_file_sha256 = $sumsSha
  signature_file = 'SHA256SUMS.txt.sig'
  signature_file_sha256 = $sigSha
  signature_bytes = $sig.Length
  trusted_by_windows = $false
}
[IO.File]::WriteAllText((Join-Path $out 'key-fingerprint.json'), ($meta | ConvertTo-Json -Depth 4) + "`n", (New-Object Text.UTF8Encoding($false)))
Write-Output ("cert_sha256=" + $cerSha)
Write-Output ("sig_bytes=" + $sig.Length)
Write-Output ("sig_sha256=" + $sigSha)
