# ReadLadder {{VERSION}} 本地自签名预览副本 — 说明

生成时间（UTC）：{{GENERATED_AT}}

本目录是 `delivery/v0.8/` 主交付（未签名）的**本地自签名预览副本**，用于在本机核对“文件确实由本次构建产生、签名后未被改动”。它不是受信任的代码签名，也不代表任何第三方背书。

## 这里有什么

| 文件 | 说明 |
| --- | --- |
| `{{INSTALLER_NAME}}` | 安装器自签名副本（NSIS，简体中文，perMachine） |
| `{{ZIP_NAME}}` | 便携包自签名副本（zip 内 `{{EXE_NAME}}` 已签名） |
| `{{CERT_FILE}}` | 签名证书公钥（DER 编码 .cer） |
| `SHA256SUMS.txt` | 安装器、便携包、证书的 SHA-256 清单 |
| `自签名说明.md` | 本文件 |

## 签名证书

- Subject：`{{SUBJECT}}`
- Thumbprint（SHA-1）：`{{THUMBPRINT}}`
- 有效期（UTC）：`{{NOT_BEFORE}}` → `{{NOT_AFTER}}`
- 证书公钥 SHA-256：`{{CERT_SHA256}}`
- 生成方式：本机 PowerShell `New-SelfSignedCertificate -Type CodeSigningCert`（RSA 3072 / SHA-256），只存在于本机证书存储 `Cert:\CurrentUser\My`；**没有**导入到任何“受信任根 / 受信任发布者”存储。
- 签名工具：Windows SDK `signtool.exe`（`/fd SHA256 /sha1 <thumbprint>`），未做时间戳。

## 为什么 `Get-AuthenticodeSignature` 不是 `Valid`

因为该证书的根不在 Windows 信任列表中，Windows 会认为签名者不受信任。看到类似下面的输出属于预期：

```powershell
Get-AuthenticodeSignature ".\{{INSTALLER_NAME}}" | Format-List Status, StatusMessage, SignerCertificate
```

只要 `SignerCertificate.Subject` 是 `{{SUBJECT}}`、`Status` 不是 `NotSigned` 而是“证书链不受信任”一类状态，说明文件确实带上了这份自签名；**这不代表可信**。签名状态由 `docs/evidence/v0.8-ui/package/selfsigned-preview-evidence.json` 如实记录。

## 哈希

- 自签名安装器：`{{INSTALLER_SHA256}}`（{{INSTALLER_BYTES}} 字节）
- 自签名便携包：`{{ZIP_SHA256}}`（{{ZIP_BYTES}} 字节）
- 便携包内 `{{EXE_NAME}}`：`{{EXE_SHA256}}`
- 证书：`{{CERT_FILE_SHA256}}`

核对：用 `Get-FileHash` 与 `SHA256SUMS.txt` 对照。主交付（未签名）的哈希见上一级 `../SHA256SUMS.txt` 与 `../安装与试用说明.md`；两组文件哈希不同，属正常。

## 可选：让本机临时信任这份自签名（仅测试，风险自负）

如果不希望每次都被 SmartScreen / 信任提示拦住，可以把公钥证书导入当前用户的信任存储：

```powershell
Import-Certificate -FilePath ".\{{CERT_FILE}}" -CertStoreLocation Cert:\CurrentUser\Root
Import-Certificate -FilePath ".\{{CERT_FILE}}" -CertStoreLocation Cert:\CurrentUser\TrustedPublisher
```

**注意**：这相当于在本机信任一把自签发的私钥签名；任何拿到该私钥的人都可冒充。仅在个人测试机临时使用，测试后建议删除：

```powershell
Get-ChildItem Cert:\CurrentUser\Root, Cert:\CurrentUser\TrustedPublisher |
  Where-Object { $_.Thumbprint -eq '{{THUMBPRINT}}' } | Remove-Item
```

本次**没有**在本机执行上述导入（未做信任预置）；当前 Windows 信任状态仍是“不信任”。

## 本次没做什么（not_run）

- 没有第三方 / 受信任的代码签名（未使用 SignPath，未购买证书）。
- 没有在干净虚拟机里做安装 / 卸载 / 升级测试；没有点开安装向导实机验证。
- 没有把证书导入任何信任存储；没有验证 SmartScreen 对新签名的新鲜度 / 信誉。
