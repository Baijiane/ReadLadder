<div align="center">

# ReadLadder · 阅读阶梯

**边读文献，边学写作。**

面向科研新手的本地优先文献阅读与写作学习工具。  
划出不理解的句子，马上看到高难词中文释义；还不理解，再点一步：原句意思、句意解析、句式结构、可迁移的写作表达。

<sub>Windows 10 / 11 x64 · 当前版本 0.8.0</sub>

<sub>[下载最新版本](https://github.com/Baijiane/ReadLadder/releases) · [问题反馈](https://github.com/Baijiane/ReadLadder/issues)</sub>

</div>

---

## 它是什么

ReadLadder 想解决的是一件很具体的事：**读英文文献时，卡住的那一下。**

不是把整篇论文丢给 AI 总结，也不是替你写论文。你照常读 PDF；遇到不懂的词、句子或好的写法，**划出来**。它用中文告诉你：

1. 这几个词在这里是什么意思；
2. 这句话准确的中文意思；
3. 句子在讲什么、结构怎么搭；
4. 作者用了什么写法，你在自己的写作里可以怎么迁移。

读到的东西还可以收进**词汇本**和**句式本**；词汇本带原句、出处和页码，句式本按写作场景自动归类。读得越多，积累越像自己的写作素材库。

> 隐私第一：文献、笔记与阅读记录只保存在本机；只有你主动划词或发起翻译时，相应的文字/所选页面才会发给你自己配置的 AI 服务。没有遥测，没有账号系统。

---

## 界面

| 文献库 | 划词：先看难词 |
| --- | --- |
| ![文献库](docs/screenshots/01-library.png) | ![划词看难词](docs/screenshots/02-coach-words.png) |
| **还不理解？看整句：原句意思 → 解析 → 句式 → 写作** | **积累：词汇本与句式本** |
| ![整句讲解](docs/screenshots/03-coach-sentence-translation.png) | ![句式本](docs/screenshots/09-learn-sentences.png) |

<details>
<summary>更多截图：OCR 选页、版式译文、设置</summary>

| | |
| --- | --- |
| ![设置 · 阅读](docs/screenshots/04-settings-reading.png) | ![全文翻译提醒](docs/screenshots/05-translation-reminder.png) |
| ![选择翻译页码](docs/screenshots/06-translation-pages-42p.png) | ![OCR 版式译文](docs/screenshots/07-translation-layout-42p.png) |
| **自动检查更新 · 侧栏「新版本」** | **设置 → 关于 · 更新源与立即检查** |
| ![更新提示](docs/screenshots/10-library-update-pill.png) | ![更新设置](docs/screenshots/11-settings-update.png) |

</details>

---

## 亮点

### 1. 划词两步，先理解再深挖

- **第一步 · 难词**：划选后立刻给出高难词/术语的中文语境义；常见词不乱列。
- **第二步 · 整句**：点「还不理解？看整句解析」，得到「原句意思 → 解析 → 句式结构 → 写作解析」。
- 可在 **设置 → 阅读** 切换「逐层显示」或「一次显示全部」。
- 划选后，选区旁直接浮出「下划线 / 高亮 / 想法」；想留下就读到的东西，不用再去右栏找按钮。不想保存就直接继续读。

### 2. 标注、积累与复习

- 下划线、高亮、写想法；都可以再次点击取消，旧版本保存的标注同样可以取消、重加。
- 顶部标注栏可为下划线/高亮换色，逐条记住颜色；支持整篇/选中颜色切换。
- 高难词一键收藏进词汇本；句式结构和写作表达可收藏进句式本；AI 自动打写作场景标签（如“定义概念”“引言开篇”“交代研究对象”）。
- 词汇本、句式本支持搜索、标签筛选、复制、删除。

### 3. 文献库，而不是文件列表

- 首页有「最近阅读/继续阅读」大卡片：只保留标题和继续阅读按钮；大卡片放“最近阅读”还是“最新导入”，可在 **设置 → 阅读 → 首页展示** 选。
- 自定义文件夹：新建、重命名、移动、删除。新建只剩图标按钮。
- 自动识别/修正导入文献的英文标题；可手动重命名；删除文献。
- 修复了导入时“文字块解析失败”的问题（页边/页眉超界矩形会被裁切到页内，不再整份拒收）。
- 侧栏为纯白简洁栏：`ReadLadder · 阅读阶梯`，左下角齿轮进设置。

### 4. 按需的 OCR 版式翻译（默认关闭）

不是一上来就“全文翻译”。你明确要做，才进入下面的流程：

1. 点阅读器右上角的翻译图标 → **「确定要全文翻译吗？」**
2. **选择页码**：默认一页不选；可以「只译正文（跳过参考文献）」、全选、清空或逐页勾选；参考文献页会被标出。
3. **费用先知道**：逐页显示约多少字符；实时估算输入/输出 token、高峰/空闲人民币费用；OCR 首次按 ¥1.5/1000 页估算，缓存命中不重复收费。
4. **全部译完才打开**：先显示逐页进度与已完成页数，过程中不显示半成品；回来后一次性展示整页译文。
5. **近似原版式**：译文按 OCR 返回的坐标覆盖在原文页面上（原页作背景 + 中文块绝对定位），不是把文章拆成线性段落。
6. **失败页优雅跳过**：OCR 对整页图版容易截断；失败页置灰跳过并保留原文，其余页照常。图表、图片保留原文。
7. **规则化过滤**：作者单位、作者姓名、期刊名、页眉页脚、DOI、引用上标等尽量不翻译；规则文档在 `docs/translation-layout-rules.md`。
8. **可换页、可返回**：译文顶栏「选择页」可重新选；「切回原文」回 PDF。没有强制双语对照。

> 公式里的行内标记（如 `\(\mathrm{CD4}^{+}\)`）会渲染成可读的 `CD4⁺` 等上/下标文本。

### 5. 自动检查更新

- **每次打开软件**自动检查一次（不阻塞使用；失败时安静地跳过）。
- 有新版本时，**左侧栏右下角**出现一个「新版本」按钮；点一下：下载 → 校验 SHA-256 → 自动启动安装包并退出旧版。
- 可在 **设置 → 关于 → 自动检查更新** 查看/修改更新源，或点「立即检查」。
- 默认更新源指向本仓库的 GitHub Releases API（`https://api.github.com/repos/Baijiane/ReadLadder/releases/latest`）；也支持改成你自己的 `latest.json` 简单清单地址。

### 6. 为第一次使用而做

- 安装界面为简体中文；应用名 `ReadLadder`。
- 首次启动先连接自己的 AI 服务：接口地址 `https://api.deepseek.com`、模型默认 `deepseek-flash`、密钥只写 Windows 凭据管理器。
- 设置收进齿轮：AI 服务 / 阅读 / 数据 / 关于。

---

## 下载与安装

> 请只在本仓库的 **Releases** 页面下载；不要运行来历不明的同名安装包。

**v0.8.0 的下载文件：**

| 文件 | 大小 | SHA-256 |
| --- | ---: | --- |
| [`ReadLadder_0.8.0_x64-setup.exe`](https://github.com/Baijiane/ReadLadder/releases/download/v0.8.0/ReadLadder_0.8.0_x64-setup.exe) | 5,929,999 B | `a5a44fba9473a29b7ff113458c06883ab53b712b090dcb043c71b015671819f8` |
| [`ReadLadder_0.8.0_x64-portable.zip`](https://github.com/Baijiane/ReadLadder/releases/download/v0.8.0/ReadLadder_0.8.0_x64-portable.zip) | 5,116,417 B | `09ca1bb8b76328b61515adb5a915258ecd9570f10d2f2ec0e2fcc24339dfe206` |
| `latest.json` | — | 自动更新清单（0.8.0 首次发布；供 0.8.1+ 使用） |
| `SHA256SUMS.txt` | — | 校验清单 |
| [`ReadLadder-0.8.0-public-key.zip`](https://github.com/Baijiane/ReadLadder/releases/download/v0.8.0/ReadLadder-0.8.0-public-key.zip) | 7,190 B | `a87135cab14989b6403a732a0ecb35d0e508d10e5ea3d62ac32e5e300fb63054`（公开公钥、分离签名与校验脚本；自签，不是受信任签名） |
| [`ReadLadder-0.8.0-self-signed-preview.zip`](https://github.com/Baijiane/ReadLadder/releases/download/v0.8.0/ReadLadder-0.8.0-self-signed-preview.zip) | 11,030,686 B | `f15696f211b2c30c20d779b5b36bcaf1b74ccba444ce92e7425147d97885d331`（同一构建的本地自签名预览副本，仅用于完整性测试；自签，不受信任） |

系统要求：Windows 10 / 11 x64；WebView2 Runtime。

**安装**

1. 下载安装包并核对 SHA-256（PowerShell：`Get-FileHash .\ReadLadder_0.8.0_x64-setup.exe -Algorithm SHA256`）。
2. 双击运行；这是按机器安装的 NSIS 安装器，会弹出 UAC；默认安装到 `C:\Program Files\ReadLadder`，创建开始菜单/桌面快捷方式，安装向导为简体中文。
3. 若 SmartScreen 提示“Windows 已保护你的电脑”，请先核对哈希；确认一致后点「更多信息 → 仍要运行」。原因见下方「代码签名」。
4. 首次启动按引导填写自己的 DeepSeek API 密钥。不填也可打开文献库/积累，但划词讲解与翻译不可用。
5. 不想安装：下载 `ReadLadder_0.8.0_x64-portable.zip`，解压运行 `ReadLadder.exe`。

更完整的图文式中文说明见 [安装与试用说明](docs/安装与试用说明.md)（也会随 Release 资产上传）。

### 代码签名

**v0.8.0 目前没有受信任的 Authenticode 代码签名。** 构建机没有受信任的代码签名证书/签名服务账号；因此 Windows 可能显示“未知发布者”或 SmartScreen 警告。

- 主资产是 unsigned（未签名）。`ReadLadder-0.8.0-self-signed-preview.zip` 里另附同一构建的本地自签名预览副本（解压为 `self-signed-preview/`，含自签名 `.cer` 公钥与说明）；它只可用于完整性校验/测试，**不等于受信任发布者签名**。
- **公开公钥 + 分离签名（自签，可供离线校验）**：`docs/public-key/`（Release 资产为 `ReadLadder-0.8.0-public-key.zip`）公开了证书 `ReadLadder-Local-Preview.cer`（CN=ReadLadder Local Preview，SHA-1 `5D1D140116D62EF4C2E19B70F8186E4010A524D6`，SHA-256 `d32d3931aad0bb148c63b222761abd64c82b7c43525732bad59eecc44d7c9655`）、对 `SHA256SUMS.txt` 的 RSA-3072/SHA-256 分离签名 `SHA256SUMS.txt.sig` 与校验脚本 `verify-release.ps1`。
  - 把安装包、便携包、`latest.json` 和 `public-key/` 目录放在同一个文件夹，运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\public-key\verify-release.ps1`：验证签名 → 校验三个文件的哈希；预期 `All checks passed (3 files).`。只使用仓库副本时，运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\docs\public-key\verify-release.ps1 -ReleaseDir <发布文件所在目录>`。
  - 它证明“文件与发布清单一致、清单确由对应私钥签名”，但**不会让 Windows 信任发布者**：证书是自签、不在 Windows 受信任列表，SmartScreen/未知发布者提示仍在。完整说明见 [docs/public-key/README.md](docs/public-key/README.md)。
- 若将来接入 SignPath Foundation 等签名服务，会在 Release 说明中更新披露；目前未申请、未获得任何 CA/SignPath 签名。

---

## 隐私与数据

- 文献 PDF、阅读记录、标注、词汇/句式积累保存在：`%APPDATA%\com.researchreader.app`（`research-reader.sqlite3`、`pdfs/`）。
- API 密钥只存 Windows 凭据管理器；不出现在数据库、导出文件、日志或本仓库。
- 仅以下用户主动操作会出网：
  - 测试 AI 连接；
  - 划词讲解（发送选中的文字、必要的相邻上下文，以及内置参考知识；不会上传整篇 PDF）；
  - OCR 版式翻译（把所选的页面 PDF 发给 DeepSeek OCR；把所选页面的正文块发给 DeepSeek 翻译）；
  - 自动检查更新（访问发布仓库的 Releases API/latest.json；不携带文献或个人信息）。
- 没有遥测、广告、账号或后台分析。
- 设置 → 数据 支持备份导出、清空文献与阅读记录/彻底清空；清空前二次确认。

This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

---

## 已知限制

- **OCR 并非稳定**：42 页论文中整页图版页可能被截断（实测失败页数量/页码有波动，常见为 31/33/35 等）；失败页会置灰跳过并保留原文。
- **版式是近似还原**：文字块按 OCR 坐标定位，但字号/行距/断行不会逐像素一致；复杂数学公式降级为可读 Unicode，不等于数学排版。
- **图片不翻译**：图内文字、图表不改写；没有图片翻译。
- **没有双语对照**：译文窗口只有译文；要看原文请「切回原文」。
- **费用是估算**：按官方公开价目估算的高峰/空闲价，不含缓存命中折扣与图片；以官方账单为准。
- **AI 会出错**：讲解、写作标签、翻译均为模型生成，仅供学习参考；重要判断请以原文/专业知识为准。
- **仅 Windows 10/11 x64**；未做 macOS/Linux。
- **仅中文界面**；界面中的英文仅限论文内容、文件名等用户数据及 API Key 等专有名词。

---

## 开发与验证

本地开发环境：Node.js 22+、Rust stable、WebView2 Runtime、Windows。

```powershell
cd app
npm ci
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\dev.ps1
```

常用检查：

```powershell
cd app
npm run build                                   # TypeScript + Vite 构建
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\v03\run-cargo-tests.ps1
```

项目结构：

- `app/src/` — React + TypeScript 前端（当前界面在 `v06/`，样式 `styles-v07.css` + `styles-v08.css`）
- `app/src-tauri/` — Tauri 2 + Rust 后端（SQLite、PDF 块、AI 调用、OCR 版式翻译、更新）
- `docs/` — 规则、报告、公钥说明与截图
- [Releases](https://github.com/Baijiane/ReadLadder/releases) — 安装包、便携包、公开公钥包与校验清单

进一步阅读：

- [OCR 版式翻译规则](docs/translation-layout-rules.md)
- [公开公钥与离线校验](docs/public-key/README.md)
- [安装与试用说明](docs/安装与试用说明.md)

---

## 许可

- 项目代码与文档：MIT（见 [LICENSE](LICENSE)）。
- 内置阅读参考知识包只作为 AI 讲解的隐藏参考，不在界面提供学习入口；文本摘录保留原论文许可（CC BY 4.0 / CC0 1.0）。详见 `app/src-tauri/resources/knowledge/biomed-open-v1.0.0/LICENSES.md`。
- 第三方依赖与 AI 服务适用各自许可/条款。

---

<div align="center">

**读不懂，就划出来。**  
ReadLadder 0.8.0 · 2026

</div>
