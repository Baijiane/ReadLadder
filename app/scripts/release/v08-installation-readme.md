# ReadLadder {{VERSION}} — 安装与试用说明

本说明随交付目录一并提供，由本地打包脚本根据本次构建结果生成（构建日期 {{BUILD_DATE}}，UTC）。

| 项目 | 值 |
| --- | --- |
| 应用名称 | **ReadLadder**（原 ResearchReader；本轮正式更名） |
| 应用版本 | {{VERSION}} |
| 适用系统 | Windows 10 / 11 x64 |
| 安装包 | `{{INSTALLER_NAME}}`（{{INSTALLER_BYTES}} 字节） |
| 安装方式 | perMachine：安装到 `C:\Program Files\ReadLadder`，需要同意 UAC 管理员提示 |
| 安装器界面 | **简体中文**（NSIS `SimpChinese`，单语言，不弹语言选择） |
| 代码签名 | 主交付包**未签名（unsigned）**：没有 Authenticode 签名，也没有 SignPath 签名。另附同一构建的**本地自签名预览副本**（`self-signed-preview/`，Windows 默认不信任，仅完整性校验；见 §11） |
| 交付性质 | 本地生产构建（`npm run tauri build` → NSIS）；**不是** GitHub Release 资产 |
| 数据目录 | 沿用 `%APPDATA%\com.researchreader.app`（identifier 未变；旧数据可继续读取） |

> 一句话：先双击 `{{INSTALLER_NAME}}`，UAC 弹窗点“是”；若 SmartScreen 拦一下，点“更多信息 → 仍要运行”。安装向导现在是中文的，按提示“下一步 → 安装 → 完成”。不想安装就用 `{{PORTABLE_NAME}}` 解压后直接运行 `{{EXE_NAME}}`。

这一版是 **v0.8 ReadLadder 品牌改版 + OCR 版式翻译**：软件改名 **ReadLadder**，应用/安装器图标换成了新的蓝渐变阶梯书页 Logo（来自你提供的 SVG），只出现在窗口标题栏/应用图标；左栏左上只显示文字 `ReadLadder` + 黑底白字 `阅读阶梯` 徽标（**品牌区域不可点击**，不再返回文献库）；安装器界面改为**全简体中文**；主程序 exe 改名为 `ReadLadder.exe`，安装目录为 `C:\Program Files\ReadLadder`。首页大卡片（hero）只保留文献标题和「继续阅读」，页数/年份等 meta 与“最近阅读”小标签已删除，并可在 设置 → 阅读 →「首页展示」里选“最近阅读”（默认）或“最新导入”。精读“句意”先显示**原句意思**再显示解析。**全文翻译**改为 **OCR 版式翻译**：确认语简化为“确定要全文翻译吗？”，选页对话框逐页显示字符数与“版式识别失败，将跳过”，增加 OCR 一次性费用提示（`¥1.5/1000 页`，首次约 ¥0.06；缓存命中不重复收费）；译文视图是**按页还原原版式**的整页译文（原页作背景 + 译文块按坐标覆盖），不再是线性段落，没有双语对照、也没有“查看原文”内联块。v0.7 的悬浮工具条（下划线 / 高亮 / 想法）、标注颜色与取消、设置「阅读」里的讲解显示方式、文件夹、积累等继续保留。

---

## 1. 这个包里有什么

| 文件 | 说明 |
| --- | --- |
| `{{INSTALLER_NAME}}` | NSIS 安装器（perMachine → `C:\Program Files\ReadLadder`，中文界面） |
| `{{PORTABLE_NAME}}` | 免安装便携包：`{{EXE_NAME}}` + `PORTABLE-README.txt`，解压即用 |
| `SHA256SUMS.txt` | 安装包、便携包与 `latest.json` 的 SHA-256 清单（三行，两空格分隔，LF） |
| `latest.json` | 自动更新信息源（备用）：`version` / `notes` / `releaseUrl` / `assets`（安装包 `name`/`url`/`size`/`sha256`）；已指向发布账号 `Baijiane`；**UTF-8 无 BOM** |
| `安装与试用说明.md` | 本文件 |

本次构建的完整哈希：

- 安装包：`{{INSTALLER_SHA256}}`
- 便携包：`{{PORTABLE_SHA256}}`
- 便携包内的 `{{EXE_NAME}}`：`{{EXE_SHA256}}`（{{EXE_BYTES}} 字节）
- `latest.json`：`{{LATEST_JSON_SHA256}}`（{{LATEST_JSON_BYTES}} 字节）

---

## 2. 先核对哈希（建议）

把交付目录放到一个可写位置，例如 `%USERPROFILE%\Downloads\v0.8`，然后在 PowerShell 里：

```powershell
cd "$env:USERPROFILE\Downloads\v0.8"
Get-FileHash ".\{{INSTALLER_NAME}}" -Algorithm SHA256
Get-FileHash ".\{{PORTABLE_NAME}}" -Algorithm SHA256
Get-FileHash ".\latest.json" -Algorithm SHA256
Get-Content ".\SHA256SUMS.txt"
```

把前三条输出（`Hash` 列）和上面给出的完整哈希、以及 `SHA256SUMS.txt` 三行里的哈希对照。一致再继续。

如果你装了 Git Bash，也可以在目录里运行 `sha256sum -c SHA256SUMS.txt`（应输出两行 `OK`）。

---

## 3. 安装（推荐路径）

1. 双击 `{{INSTALLER_NAME}}`。
2. 弹出 UAC“用户账户控制”时点 **是**。本安装器是 perMachine 模式，必须由管理员权限完成安装（见下面的“为什么是 perMachine”）。
3. 如果 Windows SmartScreen 出现“Windows 已保护你的电脑”：这个包**没有代码签名**，属预期现象。点“更多信息 → 仍要运行”（不同系统版本文案略有差异）。
4. 进入 **简体中文** NSIS 安装向导（产品名 ReadLadder）：按提示点“下一步 → 安装 → 完成”；默认安装到 `C:\Program Files\ReadLadder`，并在开始菜单和桌面创建 **ReadLadder** 快捷方式（可取消桌面快捷方式勾选）。
5. 安装完成后，从开始菜单或桌面快捷方式启动 **ReadLadder**（可执行文件是 `ReadLadder.exe`）。
6. 首次启动会先看到全屏的 **“先连接你的 AI 服务”** 引导（见 §7）。连接成功后才进入文献库。

**为什么是 perMachine**：v0.3 的 currentUser 安装器在这台机器上双击时报过 `NSIS Error: Error writing temporary file`（NSIS 往用户可写临时目录释放安装文件失败）；而以管理员身份启动后安装成功。v0.4 起改为 perMachine：双击即请求 UAC，安装进程在管理员上下文里运行并写入 `Program Files`。所以本版本**不再支持普通用户权限安装**；如果点 UAC“否”，安装不会开始。

**关于全中文安装器**：安装向导的页面文本（欢迎/安装目录/安装进度/完成页/卸载确认，以及错误与按钮）为简体中文，来自 NSIS 自带的 `SimpChinese` 语言文件与 Tauri 内置的简体中文消息文件（构建时生成的 `SimpChinese.nsh`）。已用生成的 `installer.nsi` 做静态核对（`MUI_LANGUAGE "SimpChinese"`、无英文语言、`SimpChinese.nsh` 存在且含中文 LangString）。

> 诚实说明：本次打包没有实际点击/运行安装器，也没有做干净虚拟机安装验证（见 §9）。上面的步骤来自生成的 `installer.nsi` 静态证据与上一轮的 perMachine 决策；中文界面也是静态核对，不是实机点开验证。若你安装时仍遇到失败，请走 §5 的备用办法。

---

## 4. 已装过旧版？升级 / 先卸载

**重要：本轮把产品名从 ResearchReader 改成了 ReadLadder，安装目录也由 `C:\Program Files\ResearchReader` 变为 `C:\Program Files\ReadLadder`。** 所以它算一个“新名字的新安装”，不会自动替换旧版程序目录——旧版程序可以继续留着，也可以手动卸载。**数据目录不变**（identifier 仍是 `com.researchreader.app`），因此新版会继续读到你原来的文献、设置、API Key、标注与翻译缓存。

推荐步骤（干净起见）：

1. 先完全退出正在运行的旧版 ResearchReader / 新版 ReadLadder（确认任务栏/托盘里没有它）。
2. 打开 **设置 → 应用 → 已安装的应用**，找到 **ResearchReader**（旧版），点 **卸载**（旧版向导可能是英文，按提示完成）。旧版可能是 currentUser 或 perMachine 安装；卸载时若出现 UAC 提示，点“是”。
3. 如果卸载向导询问是否保留用户数据，**选保留/不删除**。用户数据默认在 `%APPDATA%\com.researchreader.app`（见 §8），不在安装目录里。
4. 再按 §3 安装 ReadLadder {{VERSION}}。
5. 启动后：旧文献、设置、API Key、标注、收藏与翻译缓存一般应还在（同一个 `com.researchreader.app` 标识与数据目录）。若旧版卸载项还在，可按需要再卸载旧版，只保留 ReadLadder。

**从 v0.7（ResearchReader）到 v0.8（ReadLadder）的变化（请知悉）**：

- **应用名 / 窗口标题 / HTML title / About / 引导页**：均为 ReadLadder（中文可带“文献阅读与写作学习”）。`data-view`、`id`、`class` 等选择器保持兼容。
- **左栏**：左上只有文字 **ReadLadder** + 黑底白字 **阅读阶梯** 徽标（**没有侧栏 Logo**，**品牌区域不可点击**，不再返回文献库）；图标只出现在窗口标题栏/应用图标；主导航仍是 文献库 / 积累；设置仍在左栏最底部齿轮（`#library-settings-button`，提示“设置”）；“新建文件夹”只留图标按钮，不再有“+ 新建文件夹”文字版；阅读器内仍无应用侧栏、无设置入口。
- **首页大卡片（hero）**：只保留文献主标题 + 「继续阅读」按钮；删除了标题下方页数/年份/最近阅读等 meta、“最近阅读” kicker 与黄色小胶囊。新增 设置 → 阅读 → **「首页展示」**：**最近阅读（默认）** / **最新导入**（存 `localStorage['rr.v08.homeHero']`；无文献时不显示）。
- **精读句意**：在“句意”section 里先显示 **原句意思**（对原句的忠实中文翻译），再显示解析（标注“原句意思”/“解析”）；后端返回 `sentence.translation`，若旧缓存没有该字段也能正常显示（只显示解析）。
- **全文翻译**：确认弹窗标题改为 **“确定要全文翻译吗？”**（按钮：取消 / 选择页码）→ 进入页面选择对话框 → 开始后先调用 **OCR 版式识别**（首次约 10–15 秒，有加载态；`ocrCostCny` = 页数 × ¥1.5/1000，例如 2 页约 ¥0.003；首次约 ¥0.06 取决于文档页数；**OCR 缓存命中不重复收费**）→ 按所选页调用 `layout_translation_run_cmd` 生成译文 → 完成后一次性进入**按页还原版式的整页译文视图**：
  - 每页用原 PDF 页作背景（canvas 渲染），中文译文块按 OCR 坐标（x/y/w/h 归一化）绝对定位覆盖在原文上；`translatable=false` 的块（图片、表格、公式、作者单位、参考文献等）保留原样。
  - 顶部工具条：`#translation-bar`（状态文字，例如已翻译页数 / 块数）、`#translation-range-button`（重选页码）、`#tr-exit-button`（切回原文）。
  - 提示文字：**“图表与图片保留原文；图内文字未翻译。”**；版式识别失败的页会列出“第 x 页版式识别失败，已跳过，保留原文”。
  - 仍**没有双语对照**（`#reader-mode-bilingual` 不出现），也没有“查看原文”内联块；切回原文请用顶部“切回原文”按钮。
  - 页面选择对话框：`#translation-page-dialog`；默认一页不选；每行显示“第 N 页”、字符数 / “版式识别失败，将跳过”；参考文献页带「参考文献」标记；快捷按钮 **只译正文（跳过参考文献）**、**全选**、**清空**；摘要显示已选页数 / 跳过参考文献数、预计输入/输出 tokens、高峰/空闲预估费用（以官方账单为准）与 OCR 一次性费用；不选页不能开始（“开始翻译（0 页）”为禁用态）。
  - 失败时保留在原文并显示错误（可重试/取消）；取消只停止后续页，已缓存页保留。
- **新增/保留**：v0.7 的悬浮工具条（下划线 / 高亮 / 想法，再点取消，想法弹层）、标注颜色与取消、设置 → 阅读 的讲解显示方式（逐层显示 / 一次显示全部）、积累、文件夹、自动标题、查词、护眼、快捷键等全部继续可用。
- **图标与安装器**：应用图标（PNG/ICO/ICNS）由用户提供的 `图片2.svg`（530×557，蓝渐变）重新生成；`installerIcon` / `uninstallerIcon` 也用它；NSIS 界面是简体中文。**exe 文件名是 `ReadLadder.exe`**（`tauri.conf.json` 的 `mainBinaryName`），但 Cargo 的 `[[bin]]` 名仍是 `research-reader`（开发脚本不受影响）。

**想完全隔离、不碰旧数据**：安装前不要卸载旧版也行——启动前设置环境变量 `RESEARCH_READER_DATA_DIR` 指向一个新目录即可（见 §8），这样新版本用全新数据；或者直接用便携版。

说明：升级/覆盖安装、保留旧数据的端到端流程本次**未实测**（not_run）；以上是基于同一 identifier、同一数据目录与旧版卸载向导的保守步骤。旧版与新版可并存（不同安装目录/开始菜单项）；新版与旧版数据目录相同，不要同时开两个版本写同一数据。

---

## 5. 如果双击安装仍不成功

按顺序试：

1. 右键 `{{INSTALLER_NAME}}` → **以管理员身份运行**（绕过 UAC 弹窗没出现/没点“是”的情况）。
2. 检查杀毒软件/安全软件是否拦截了安装器或 NSIS 释放临时文件；临时放行后重试。
3. 确认 C 盘和 `%TEMP%` 有足够空间；可清理 `%TEMP%` 后再试。
4. 确认旧版已卸载（§4），避免同 identifier 残留冲突。
5. 使用便携版（§6）——解压后直接运行 `ReadLadder.exe`，不经过安装器，是最低摩擦的备用路径。
6. 仍不行：请保留错误截图/报错原文（例如 “Error writing temporary file”），连同 Windows 版本反馈给构建者。

---

## 6. 便携版（免安装备用）

1. 解压 `{{PORTABLE_NAME}}` 到一个你信任的目录（例如 `D:\ReadLadder\`）。
2. 双击其中的 `{{EXE_NAME}}`（同目录另有 `PORTABLE-README.txt`）。
3. 便携版不写 `Program Files`、不创建快捷方式；也不附带 WebView2 引导安装，需要系统已有 WebView2 Runtime（Windows 11 通常自带；没有时从微软官网装 Evergreen Runtime）。
4. 默认同样使用 `%APPDATA%\com.researchreader.app` 作为数据目录。想试验全新数据、不碰已有文献：

```powershell
$env:RESEARCH_READER_DATA_DIR = "D:\ReadLadderData\v08-try"
.\{{EXE_NAME}}
```

（同一个 PowerShell 窗口里启动的程序都会用这个数据目录；关掉窗口/重启资源管理器后环境变量不保留。）

5. 便携版也是未签名文件，SmartScreen 同样可能提示“更多信息 → 仍要运行”。

---

## 7. 首次启动与 v0.8 新流程

### 7.1 首次启动：连接 AI 服务

全新数据目录（或全新 profile）第一次启动时，会先出现一张 **“先连接你的 AI 服务”** 全屏引导卡片：

- **接口地址**（默认占位 `https://api.deepseek.com`）
- **模型名称**（默认占位 `deepseek-flash`）
- **密钥**（密码框，只保存在本机）
- 按钮：**保存并开始** / **测试连接**

连接成功后才能进入主界面。若本机已有旧的 provider 配置（同一 `com.researchreader.app` 数据目录），会跳过引导直接进入文献库。

### 7.2 左栏（统一侧栏）

- 左上角是文字品牌 **ReadLadder** + 黑底白字 **阅读阶梯** 徽标（没有侧栏 Logo，**不可点击**）；应用图标在窗口标题栏/任务栏。
- 两个主入口：**文献库**、**积累**；当前视图的入口有蓝色高亮/胶囊。
- **设置**不在主导航里：它在左栏最底部，是一个小齿轮图标按钮（`aria-label` / 提示为“设置”）；点击进入设置视图。
- 左栏中段是**文件夹**：全部 / 未分组 / 自建文件夹；新建文件夹是**图标按钮**（不再有“+ 新建文件夹”文字）；可以新建、重命名、删除（删文件夹不删文献）、移动文献。
- **没有“阅读”一级导航**：点开一篇文献后进入二级阅读器，阅读器没有应用侧栏，也没有设置入口。

### 7.3 文献库 / 首页

- 顶部是“文献库”标题、“共 N 篇 本地保存”副标题，导入 PDF（也可把 PDF 拖进窗口）、搜索、排序。
- **首页大卡片（hero）**：蓝色卡片上只显示文献主标题与「继续阅读」按钮；没有页数/年份等 meta，也没有“最近阅读”小标签或黄色胶囊。它显示哪一篇由 设置 → 阅读 →「首页展示」决定：**最近阅读（默认）** 或 **最新导入**。
- 文档行：点击进入阅读；行内的 ⋯ 菜单可重命名、移动文件夹、复制标题、删除（有确认）。
- 自动识别并修正标题：导入时取 PDF 元数据/启发式建议标题；你重命名后不会被覆盖。
- 空库 / 空文件夹都有空态提示与导入入口；没有文献时不显示 hero。

### 7.4 阅读器

- 顶栏：返回（`#reader-back`）、文档标题、缩放 − 值 +、适应、护眼、翻译、标注（带计数）。
- 快捷键：`Ctrl + +` / `Ctrl + -` / `Ctrl + 0`（恢复 100%）；位置记忆。
- 正文：白纸 PDF 画布；已保存的下划线 / 高亮 / 笔记会画在文字上；标注可在顶栏换颜色。
- **划词：悬浮工具条 + 精读助手**。用鼠标拖选一段英文 → 选区旁出现悬浮工具条，右侧同时滑出「精读助手」面板：
  - 工具条有三个按钮：**下划线**、**高亮**、**想法**。点下划线 / 高亮即保存，**再点同一个按钮可取消**（状态与原文画线、顶栏标注计数同步）；“想法”会弹出输入框，填写后保存 / 可删除。
  - 划词**不会自动保存任何标注**；悬浮工具条停在选区旁，直到你点击别处、按 `Esc` 或重新划选。
  - **逐层显示**（默认）：先给这段文字里的**高难词**与中文语境义；点 **“还不理解？看整句解析”** → **句意**（先“原句意思”，再“解析”）、句式结构、写作解析（带写作场景标签）。
  - **一次显示全部**（设置 → 阅读 里切换）：划词后自动同时请求高难词与整句解析，直接全部显示，没有“看整句解析”按钮；请求失败仍可重试。
  - 选中词 → 查词浮层（中文释义）。
  - 按 `Esc` 或点面板右上角 × 关闭；顶栏「标注」按钮可打开标注 tab，跳转或删除标注。
  - 右键文本可复制 / 取消选择。
- **全文翻译 = OCR 版式翻译**：默认关闭。点顶栏“翻译” → 出现 **“确定要全文翻译吗？”** 提醒（说明：可只选择需要翻译的页码，翻译完成后查看整页译文；按钮：取消 / 选择页码）→ 确认后先显示“正在读取页码…”（首次会调用 OCR，可能等 10–15 秒；这会按页收取一次性 OCR 费用）→ **“选择要翻译的页面”** 对话框：
  - 逐页勾选（默认一页都不选）；每行显示页号、约多少字符；参考文献页带 **「参考文献」** 标记；版式识别失败的页置灰并写 **“版式识别失败，将跳过”**。
  - 快捷按钮：**只译正文（跳过参考文献）**、**全选**、**清空**；摘要显示“已选 N 页 / 共 M 页；跳过 K 页参考文献”、预计输入/输出 tokens、**预估费用**（高峰/空闲，以官方账单为准）、**OCR 版式识别一次性费用**（“版式识别：首次约 ¥… / 已缓存，本次不再收费”）。
  - 点“开始翻译（N 页）”后，按页调用翻译并在 `#translation-progress-dialog` 显示进度（“正在识别版式并翻译 · 第 x / y 页…”）；可“取消翻译”。**完成前不显示任何半成品**；全部成功后一次性进入译文视图。
  - **译文视图**：按所选页显示整页译文——原 PDF 页作背景，中文译文块按 OCR 坐标覆盖在原版式上；图片、表格、公式与不可译块保留原样。顶部工具条含 `#translation-bar`（状态）、`#translation-range-button`（重新选页）与 `#tr-exit-button`（切回原文）。有小字提示“图表与图片保留原文；图内文字未翻译。”；版式识别失败页会提示“第 x 页版式识别失败，已跳过，保留原文。”
  - 译文视图是**单语**的：没有双语对照，也没有“查看原文”内联块；要对照原文请点“切回原文”。
  - 翻译会把你所选页面的英文原文发送给 AI 服务；版式识别会把 PDF 页面发送给 OCR 服务。翻译使用你配置的 AI key。
- 没配 AI（或网络/密钥有问题）时：精读面板会显示错误原因与“重试”；**本地阅读、翻页、缩放、标注不受影响**。

### 7.5 积累

- **词汇本** / **句式本** 两个 tab；有搜索、标签筛选、复制、删除。
- 词汇本来自讲解卡里的 ☆ 收藏；句式本来自整句解析里的收藏。带原句、来源、页码、日期。
- 空状态会提示“还没有收藏的词汇/句式”。

### 7.6 设置（4 个 tab，从左侧底部齿轮进入）

- **AI 服务**：接口地址、模型、API 密钥、保存、测试连接；显示已配置/未配置。新配置默认模型 `deepseek-flash`。
- **阅读**：讲解显示方式 —— **逐层显示（默认）** / **一次显示全部**（`rr.v07.coachMode` = `step` / `all`）；**首页展示** —— **最近阅读（默认）** / **最新导入**（`rr.v08.homeHero`）。选择立即生效并保存在本机。
- **数据**：导出备份、清空工作区、彻底清空等（危险操作要二次确认）。
- **关于**：版本号等；确认看到 **{{VERSION}}** 与 ReadLadder 名称。下方「自动检查更新」显示更新源地址（默认是 `https://api.github.com/repos/Baijiane/ReadLadder/releases/latest`）、保存、立即检查与状态文字。

### 7.7 推荐试用顺序

1. 启动 → 看到“先连接你的 AI 服务”引导（默认模型名 `deepseek-flash`）。有 DeepSeek key 时填 DeepSeek 地址/模型/key → 保存并开始；没有 key 可先不填，点“保存并开始”看是否被引导拦住（首次必须连接一次）。
2. 进入文献库空态：看左栏文字品牌 ReadLadder + 阅读阶梯 徽标（不可点）、两个主入口（文献库 / 积累）、底部小齿轮（设置）与导入卡片；确认没有“+ 新建文件夹”文字。
3. 点左栏底部齿轮 → 设置四个 tab（AI 服务 / 阅读 / 数据 / 关于）各点一遍；在「阅读」里试一次“一次显示全部”再切回“逐层显示”，再试「首页展示」切换 最近阅读 / 最新导入；点左栏“文献库”回来。
4. 点左栏“积累”→ 词汇本 / 句式本空态 → 点“文献库”回来。
5. 导入 `app\fixtures\single-column.pdf` 或你自己的 PDF → 看首页大卡片只剩标题 +「继续阅读」（没有页数/年份/“最近阅读”字样）→ 点「继续阅读」进入阅读 → 缩放一下 → 拖选一段英文。
6. 看选区旁的悬浮工具条与右侧「精读助手」：点“下划线”→ 再点一次取消 → 点“高亮”→ 点“想法”写一条并保存；有 key 时看“句意”是否先显示原句意思再显示解析；切到“一次显示全部”再划选一次，看是否自动给出整句解析。
7. 关闭面板（Esc），再点顶栏“标注”看标注 tab：可跳转、删除；顶栏换色。
8. 关闭 app 再打开（或重新点开这篇文献）：确认标注还在、首页 hero 按你的“首页展示”设置显示。
9. （可选）点顶栏“翻译”→ 看到 **“确定要全文翻译吗？”** → 点“选择页码”→ 选页对话框：看参考文献标记/“版式识别失败，将跳过”行/快捷按钮/预计 token 与费用/OCR 费用 → 取消关闭。若你愿意花一次 OCR + 翻译费用（需要有效 key）：选 1–2 页正文 → 开始翻译 → 等待 → 看按页还原版式的整页译文、顶部工具条与提示文字 → “切回原文”回原文视图；确认没有双语 / “查看原文”内联块。
10. 设置 → 关于：确认版本 {{VERSION}} 和 ReadLadder 名称。

### 7.8 自动检查更新（v0.8 首个正式版功能）

- 每次启动会自动向更新源查询一次；更新源不可达或超时会静默失败，不影响正常使用（也不会弹出更新按钮）。
- 默认更新源是 GitHub Releases API 地址 `https://api.github.com/repos/Baijiane/ReadLadder/releases/latest`，指向公开仓库 `Baijiane/ReadLadder`；也可以在 设置 → 关于 → 自动检查更新 填入自己的更新源地址并「保存」（保存在 localStorage `rl.update.feedUrl`，下次启动生效），再点「立即检查」验证。
- 发现新版本时，左栏右下（齿轮旁）会出现「新版本」按钮（`#update-pill`，带版本号）；点击会下载安装器、校验 SHA-256 并启动安装器，期间按钮显示进度并禁用。
- `latest.json` 是备用更新源/离线信息文件：`version`、`notes`、`releaseUrl`，以及 `assets`（安装包 `name` / `url` / `size` / `sha256`）。它已指向 `Baijiane/ReadLadder` 并作为 Release 资产上传；也可在「关于」里填入它的直链（如 `https://github.com/Baijiane/ReadLadder/releases/latest/download/latest.json`）。**该文件必须是无 BOM 的 UTF-8**（本包内的是）。
- 打包自检针对隔离配置，只验证“不可达时静默、无新版本时不显示按钮、关于页控件可见且立即检查给出友好失败提示”；默认源已改为真实仓库 `Baijiane/ReadLadder`。本地回环更新源上的“新版本提示 → 下载 → 校验 → 启动安装器”链路已在开发实例另行验证；真实 GitHub 发布后的下载/校验/启动链路仍需发布后确认（如实记为 not_run）。

---

## 8. 数据、卸载与清理

- **默认数据目录**：`%APPDATA%\com.researchreader.app`（即 `C:\Users\<你>\AppData\Roaming\com.researchreader.app`）。文献库、文件夹、设置、API Key、标注、收藏、翻译缓存、OCR 缓存都保存在这里。**identifier 未变，原 ResearchReader 的数据仍在这里并被 ReadLadder 读取。**
- **自定义数据目录**：设置环境变量 `RESEARCH_READER_DATA_DIR` 指向一个绝对路径后再启动；便携版与安装版都支持。
- **导出 / 清空**：设置 → 数据；另有“彻底清空”危险操作，需要确认。
- **卸载（安装版）**：Windows 设置 → 应用 → 已安装的应用 → **ReadLadder** → 卸载；或开始菜单里的卸载入口；也可运行 `C:\Program Files\ReadLadder\uninstall.exe`。perMachine 安装会需要 UAC。旧版 **ResearchReader** 是独立卸载项（若没卸，见 §4）。
- **卸载后数据**：卸载程序通常只移除程序目录与快捷方式；如果你要彻底清理，请手动删除 `%APPDATA%\com.researchreader.app`（这会永久删除文献、标注、设置与 API Key）。若想保留数据，不要删它，之后重装仍可使用。
- **便携版**：直接删除解压目录即可；数据清理同上。

---

## 9. 本次已验证 / 未验证

**已验证（打包脚本静态检查，全部通过；明细见 `package-artifact-evidence.json` 的 `checks`）**

- 生产构建成功（`app\scripts\package.ps1` → `npm run tauri build`，exit 0），产物由本次构建重新写出。
- `app/package.json`、`app/src-tauri/tauri.conf.json`、`app/src-tauri/Cargo.toml` 版本一致为 {{VERSION}}。
- 窗口标题 `ReadLadder`、默认 1320×840、最小 1100×720；`mainBinaryName=ReadLadder`；NSIS `installMode=perMachine`；WebView2 `embedBootstrapper`。
- NSIS 中文：`bundle.windows.nsis.languages=["SimpChinese"]`、`displayLanguageSelector=false`；生成的 `installer.nsi`：`!define INSTALLMODE "perMachine"`、`RequestExecutionLevel admin`、`!insertmacro MUI_LANGUAGE "SimpChinese"`、`!include "...\SimpChinese.nsh"`，且 `SimpChinese.nsh` 含中文 LangString（Tauri 的简体中文消息）。
- 应用图标：`app/src-tauri/icons/{32x32.png,128x128.png,128x128@2x.png,icon.ico}` 来自 `图片2.svg`，已核对 PNG 尺寸/ICO 头；`installerIcon` / `uninstallerIcon` 指向 `icons/icon.ico`，生成脚本中 `INSTALLERICON` 非空。
- 安装器与主程序的 PE 版本信息：`ProductName=ReadLadder`，`ProductVersion={{VERSION}}`，`FileVersion={{VERSION}}`。
- Authenticode：安装器与 exe 均为 `NotSigned`（unsigned，未伪造任何签名）。
- 交付文件 SHA-256 与 `SHA256SUMS.txt` 的 3 行一致（安装包、便携包、latest.json）；便携 zip 含 `{{EXE_NAME}}` 与 `PORTABLE-README.txt`；`latest.json` 为无 BOM UTF-8、指向 `Baijiane/ReadLadder`，其中安装包 sha256/size 与最终安装包一致。
- 运行时探针（生产 exe，独立空数据目录 + 独立 WebView2 profile + 独立 CDP 端口）：见 `runtime/runtime-probe.json`；覆盖 ReadLadder 品牌文字+阅读阶梯徽标且侧栏无 Logo/不可点/无“+ 新建文件夹”文字/底部齿轮/首页 hero 文案/设置「阅读」的首页展示与讲解模式/提醒新文案/选页对话框与费用/OCR 版式译文（如可跑）等关键路径；并检查无未捕获异常、无 console/log error、无横向溢出（含窄窗 900×650），截图在 `runtime/` 下。
  - **注意**：探针的隔离数据目录里没有配置 API Key；因此它验证的是精读面板的**出现**与**未配置 AI 时的错误态**。点「选择页码」后，若当下无法完成版式识别 plan（隔离 profile 无 provider），探针会如实记录 `#translation-error-dialog` 的优雅错误路径（原 PDF 保持、不进译文视图），并把依赖选页对话框的检查标记为 **skipped**（不伪造通过）；选页对话框/费用/OCR 译文等检查只有在 plan 成功时才计为 executed。**探针不会发起真实 AI/OCR 请求**；真实 AI 讲解与全文翻译链路由 lead 在开发实例（带真实密钥）里另测（若未打通会如实记为 not_run）。

**未验证（not_run，如实声明）**

- 没有点开/运行本安装器（没有做无人值守或静默安装）；没有安装到 `Program Files\ReadLadder` 后启动已安装副本。
- 没有在干净的 Windows 10/11 虚拟机里做安装/卸载/升级验证；没有验证 UAC 与 SmartScreen 的弹窗表现；**没有实机逐页点击安装向导确认中文界面**（中文是静态核对 `installer.nsi` / `SimpChinese.nsh` 的结果）。
- 没有测试卸载程序、开始菜单/桌面快捷方式、WebView2 引导器安装；没有实测从旧版 ResearchReader 到 ReadLadder 的覆盖安装/数据保留端到端流程。
- 没有做**受信任**的代码签名（主交付为 unsigned；未使用 SignPath，未配置 SignPath 密钥/证书）。另有本地自签名预览副本（见 §11），它是本机临时证书签的，Windows 默认不信任，**不等于**受信任签名。
- 运行时探针没有配置 AI 服务，未测真实划词讲解响应质量、收藏、查词、OCR 版式翻译与全文译文渲染（这些需真实 key/网络）；这些由 lead 在开发实例里以真实 key 验证（以 lead 的实拍结论为准）。
- 未验证旧版 translation_* 数据/缓存的兼容路径与极端 PDF 版式。
- 自动更新的真实下载 / 校验 / 启动安装器链路未在打包探针里跑通（探针的隔离 profile 不联网；默认 feed 已指向 `Baijiane/ReadLadder`。本地回环 feed 已验证提示/下载/校验/启动链路，真实 GitHub 发布后的链路待确认）。

---

## 10. 证据与复现

证据目录：`docs/evidence/v0.8-ui/package/`

- `package-artifact-evidence.json` / `artifact-evidence.json`：打包静态检查与产物哈希（同一内容）。
- `build.log`：本次 `app\scripts\package.ps1` 的完整构建日志（起止时间、exit code、stdout/stderr）。
- `runtime/`：运行时探针的 `runtime-probe.json`、`runtime-probe.log`、`runtime-launch.json`、截图。
- `package-evidence.md`：本轮打包 + 运行时探针的人读汇总。
- 另存：生成的 `generated-installer.nsi`。
- `delivery/v0.8/latest.json`：自动更新信息源（发布账号 `Baijiane`；哈希列入 `SHA256SUMS.txt`）。

复现命令（在仓库根目录执行）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File app\scripts\release\package-v08.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File app\scripts\release\run-v08-runtime-probe.ps1
```

补充检查（可选）：

```powershell
Get-AuthenticodeSignature ".\{{INSTALLER_NAME}}" | Format-List Status, StatusMessage
(Get-Item ".\{{INSTALLER_NAME}}").VersionInfo | Format-List ProductName, ProductVersion, FileVersion
```

说明：`package-v08.ps1 -SkipBuild` 只用于复用已有构建产物做静态复检（本次正式交付未使用）；日常交付请直接运行上面的完整命令。GitHub Release 的签名/证明流程是另一条线，见 `docs/release-signing.md`，与本次本地交付包无关。旧版（v0.7 / ResearchReader）交付保持不变，见 `delivery/v0.7/`。

---

## 11. 可选：本地自签名预览副本（`self-signed-preview/`，Windows 默认不信任）

`delivery/v0.8/` 的主交付包（上面的 `{{INSTALLER_NAME}}` 和 `{{PORTABLE_NAME}}`）**没有 Authenticode 签名**。为便于在本机核对“文件确实来自这次构建、之后未被改写”，另附同一构建的**本地自签名预览副本**：

- `self-signed-preview/ReadLadder_{{VERSION}}_x64-setup-selfsigned.exe`：安装器的自签名副本；
- `self-signed-preview/ReadLadder_{{VERSION}}_x64-portable-selfsigned.zip`：便携包的自签名副本（zip 内的 `ReadLadder.exe` 已签名）；
- `self-signed-preview/ReadLadder-Local-Preview.cer`：签名证书的公钥（DER）；
- `self-signed-preview/SHA256SUMS.txt`、`self-signed-preview/自签名说明.md`：上述副本的哈希与说明。

**重要提醒**

- 该证书是打包时在本机用 `New-SelfSignedCertificate` 生成的临时证书（`CN=ReadLadder Local Preview`），**不是**受信任的代码签名证书。Windows 默认不信任它，SmartScreen/安全提示仍可能出现；`Get-AuthenticodeSignature` 的 `Status` 会显示为不受信任的状态（不是 `Valid`）。
- 它**不能**代替 SignPath / 商业代码签名证书，也不代表任何第三方背书；仅用于本机完整性校验与流程预演。
- 正式受信任签名（SignPath Foundation 或商业证书）**尚未完成**，需要走 `docs/release-signing.md` 的流程；本交付不包含受信任签名。
- 核对签名者：`Get-AuthenticodeSignature ".\self-signed-preview\ReadLadder_{{VERSION}}_x64-setup-selfsigned.exe" | Format-List Status, StatusMessage, SignerCertificate, TimeStamperCertificate`。想临时信任该证书（仅本机测试，风险自负）见 `self-signed-preview/自签名说明.md`。
- 主交付（未签名）的哈希仍以 `SHA256SUMS.txt` 与 §1 的数值为准；两份副本内容不同，哈希各自独立。
