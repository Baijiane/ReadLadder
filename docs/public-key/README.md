# 公开公钥与离线签名校验（ReadLadder 0.8.0）

这个目录让任何拿到安装包的人，可以用**公开的公钥**检查三件事：

1. `SHA256SUMS.txt` 确实由对应的私钥签名（没有被换过）；
2. 安装包、便携包、`latest.json` 的 SHA-256 与清单一致（文件没有被改过）；
3. 这三个文件的签名在发布时使用的是同一把密钥。

它是一条独立于 Windows 的可验证来源链，**不是** Windows 受信任的发布者签名，也不会消除 SmartScreen 的“未知发布者”提示。原因见文末。

## 目录内容

| 文件 | 说明 |
| --- | --- |
| `ReadLadder-Local-Preview.cer` | 自签代码签名证书（X.509，含 RSA 公钥）。1,050 字节。 |
| `SHA256SUMS.txt` | 与 `delivery/v0.8/SHA256SUMS.txt` 完全相同的校验清单（275 字节）。 |
| `SHA256SUMS.txt.sig` | 对 `SHA256SUMS.txt` 原始字节的 RSA-3072 / SHA-256 分离签名（384 字节）。 |
| `key-fingerprint.json` | 证书指纹、有效期、算法、签名文件哈希等机器可读信息。 |
| `verify-release.ps1` | 一键离线校验脚本（Windows PowerShell 5.1 或 PowerShell 7 均可）。 |

## 公钥指纹（请从可信渠道核对）

- 证书主题：`CN=ReadLadder Local Preview`
- SHA-1 指纹：`5D1D140116D62EF4C2E19B70F8186E4010A524D6`
- 证书 SHA-256：`d32d3931aad0bb148c63b222761abd64c82b7c43525732bad59eecc44d7c9655`
- 有效期（UTC）：`2026-12-27T06:38:30Z` → `2027-06-25T06:48:29Z`
- `SHA256SUMS.txt` 的 SHA-256：`f540c5ce0614ae873fac4c703466d9f14ff1765c94417ef152b446c3428155d5`
- `SHA256SUMS.txt.sig` 的 SHA-256：`b7aaf03af9ad9755dced61467e5f27291aec0dc2418453e4a95f725c24b3921e`

> 把公钥发到哪个渠道，决定了它值不值得信任。请以你实际下载本文件的渠道为准（例如本仓库的提交记录、GitHub Release 页面）。如果只拿到别人转发的一个 `.cer`，任何人都可以生成另一把同名证书。

## 一键校验

把从 GitHub Release 下载的 `ReadLadder_0.8.0_x64-setup.exe`、`ReadLadder_0.8.0_x64-portable.zip` 和 `latest.json` 放在同一个文件夹里（该文件夹已含本 `public-key/` 子目录），然后运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\public-key\verify-release.ps1
```

如果使用的是仓库里的副本（`docs/public-key/`），先把三个发布文件放在同一个文件夹（例如 `.\release`），再指定该目录：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\docs\public-key\verify-release.ps1 -ReleaseDir .\release
```

脚本会：

1. 读取证书，打印主题、SHA-1、SHA-256 和有效期；
2. 用证书中的 RSA 公钥验证 `SHA256SUMS.txt.sig` → `Signature over SHA256SUMS.txt : VALID`；
3. 对 `SHA256SUMS.txt` 中每一项计算 SHA-256 并比较 → 全部 `OK`；
4. 输出 `All checks passed (3 files).` 并以退出码 0 结束。

如果只拿到了 `public-key/` 目录、没有安装包，也可以先单独验签（第 2 步）；文件哈希会显示 `MISSING`，需要和发布文件放在同一目录下再跑一次才能得到完整通过。

### 不跑脚本时的手动校验

```powershell
# 1) 公钥指纹
Get-FileHash .\public-key\ReadLadder-Local-Preview.cer -Algorithm SHA256
# 2) 文件 SHA-256，应与 public-key\SHA256SUMS.txt 三行一致
Get-FileHash .\ReadLadder_0.8.0_x64-setup.exe -Algorithm SHA256
Get-FileHash .\ReadLadder_0.8.0_x64-portable.zip -Algorithm SHA256
Get-FileHash .\latest.json -Algorithm SHA256
# 3) 验证分离签名（.NET）
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2((Resolve-Path .\public-key\ReadLadder-Local-Preview.cer))
$rsa  = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($cert)
$rsa.VerifyData([IO.File]::ReadAllBytes((Resolve-Path .\public-key\SHA256SUMS.txt)),
  [IO.File]::ReadAllBytes((Resolve-Path .\public-key\SHA256SUMS.txt.sig)),
  [System.Security.Cryptography.HashAlgorithmName]::SHA256,
  [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
# 应输出 True
```

## 它证明了什么、不证明什么

**证明：**

- 发布者持有与 `ReadLadder-Local-Preview.cer` 中的公钥配对的私钥；
- 我们交付的安装包/便携包清单与签名均是完整、未被改动的；
- 在一段可信渠道上（例如 GitHub 仓库/GitHub Release）公布过这个指纹后，替换安装包还需要同时替换公钥并让用户核对指纹，否则验签失败。

**不证明：**

- 不证明发布者是经独立审计的真实主体——没有 CA 或第三方核验过这个自签身份；
- 不改变 Windows 对文件的判定：证书链不在 Windows 受信任列表，`Get-AuthenticodeSignature` 仍会显示 `UnknownError`；SmartScreen 仍可能提示未知发布者；
- 私钥只保存在**本机当前用户证书存储**中（`Cert:\CurrentUser\My`），没有 HSM/硬件保护、没有时间戳服务；重装系统或清理证书后旧私钥不可恢复；
- 主交付（`delivery/v0.8/`）的四件文件本身**未**做 Authenticode 签名；Authenticode 只用于 `delivery/v0.8/self-signed-preview/` 里的预览副本。本目录的分离签名覆盖的是校验清单，而不是给 exe 加签。

如果你需要一个真正“Windows 信任”的签名，仍需要正规 CA 的代码签名证书（或 SignPath 等受信签名服务）。公开自签公钥是给愿意手动核对的人一条可验证的路径，而不是替代品。

## 重新生成签名

私钥在本机 `Cert:\CurrentUser\My` 中，主题 `CN=ReadLadder Local Preview`；签名脚本是 `app/scripts/release/make-public-key-signature.ps1`。**请不要把私钥、PFX 或证书存储导出文件提交到仓库。**
