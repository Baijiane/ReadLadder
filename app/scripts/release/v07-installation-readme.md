# ResearchReader {{VERSION}} — 安装与试用说明

本说明随交付目录一并提供，由本地打包脚本根据本次构建结果生成（构建日期 {{BUILD_DATE}}，UTC）。

| 项目 | 值 |
| --- | --- |
| 应用版本 | {{VERSION}} |
| 适用系统 | Windows 10 / 11 x64 |
| 安装包 | `{{INSTALLER_NAME}}`（{{INSTALLER_BYTES}} 字节） |
| 安装方式 | perMachine：安装到 `C:\Program Files\ResearchReader`，需要同意 UAC 管理员提示 |
| 代码签名 | **未签名（unsigned）**：没有 Authenticode 签名，也没有 SignPath 签名 |
| 交付性质 | 本地生产构建（`npm run tauri build` → NSIS）；**不是** GitHub Release 资产 |

> 一句话：先双击 `{{INSTALLER_NAME}}`，UAC 弹窗点“是”；若 SmartScreen 拦一下，点“更多信息 → 仍要运行”。不想安装就用 `{{PORTABLE_NAME}}` 解压后直接运行 `{{EXE_NAME}}`。

这一版是 **v0.7 交互修订 + 钴蓝主题视觉**：设置移到左栏底部齿轮图标；划词时在选区旁出现悬浮工具条（下划线 / 高亮 / 想法，再次点击可取消）；设置新增「阅读」tab（逐层显示 / 一次显示全部）；全文翻译改为先选页并显示预估费用，译文改为纯译文单语视图（不再有双语对照，也没有“查看原文”）；新配置默认模型改为 `deepseek-flash`。统一的侧栏、积累、文件夹、自动标题、标注、查词、护眼、快捷键等继续保留。

---

## 1. 这个包里有什么

| 文件 | 说明 |
| --- | --- |
| `{{INSTALLER_NAME}}` | NSIS 安装器（perMachine，安装到 Program Files） |
| `{{PORTABLE_NAME}}` | 免安装便携包：`{{EXE_NAME}}` + `PORTABLE-README.txt`，解压即用 |
| `SHA256SUMS.txt` | 上面两个文件的 SHA-256 清单（两空格分隔，LF） |
| `安装与试用说明.md` | 本文件 |

本次构建的完整哈希：

- 安装包：`{{INSTALLER_SHA256}}`
- 便携包：`{{PORTABLE_SHA256}}`
- 便携包内的 `{{EXE_NAME}}`：`{{EXE_SHA256}}`（{{EXE_BYTES}} 字节）

---

## 2. 先核对哈希（建议）

把交付目录放到一个可写位置，例如 `%USERPROFILE%\Downloads\v0.7`，然后在 PowerShell 里：

```powershell
cd "$env:USERPROFILE\Downloads\v0.7"
Get-FileHash ".\{{INSTALLER_NAME}}" -Algorithm SHA256
Get-FileHash ".\{{PORTABLE_NAME}}" -Algorithm SHA256
Get-Content ".\SHA256SUMS.txt"
```

把前两条输出（`Hash` 列）和上面给出的完整哈希、以及 `SHA256SUMS.txt` 两行里的哈希对照。三者一致再继续。

如果你装了 Git Bash，也可以在目录里运行 `sha256sum -c SHA256SUMS.txt`（应输出两行 `OK`）。

---

## 3. 安装（推荐路径）

1. 双击 `{{INSTALLER_NAME}}`。
2. 弹出 UAC“用户账户控制”时点 **是**。本安装器是 perMachine 模式，必须由管理员权限完成安装（见下面的“为什么是 perMachine”）。
3. 如果 Windows SmartScreen 出现“Windows 已保护你的电脑”：这个包**没有代码签名**，属预期现象。点“更多信息 → 仍要运行”（不同系统版本文案略有差异）。
4. 进入 NSIS 安装向导（界面为英文，产品名 ResearchReader）：按提示 → Install → Finish；默认安装到 `C:\Program Files\ResearchReader`。
5. 安装完成后，从开始菜单或桌面快捷方式启动 **ResearchReader**。
6. 首次启动会先看到全屏的 **“先连接你的 AI 服务”** 引导（见 §7）。连接成功后才进入文献库。

**为什么是 perMachine**：v0.3 的 currentUser 安装器在这台机器上双击时报过 `NSIS Error: Error writing temporary file`（NSIS 往用户可写临时目录释放安装文件失败）；而以管理员身份启动后安装成功。v0.4 起改为 perMachine：双击即请求 UAC，安装进程在管理员上下文里运行并写入 `Program Files`。所以本版本**不再支持普通用户权限安装**；如果点 UAC“否”，安装不会开始。

> 诚实说明：本次打包没有实际点击/运行安装器，也没有做干净虚拟机安装验证（见 §9）。上面的步骤来自已生成的 `installer.nsi` 静态证据与上一轮的 perMachine 决策；若你安装时仍遇到失败，请走 §5 的备用办法。

---

## 4. 已装过旧版？升级 / 先卸载

如果你这台机器之前装过旧版（0.1.0 的 p7 版、v0.4 预览版、v0.5 或 v0.6）：

1. 先完全退出正在运行的 ResearchReader（确认任务栏/托盘里没有它）。
2. 打开 **设置 → 应用 → 已安装的应用**，找到 ResearchReader，点 **卸载**（卸载向导也是英文，按提示完成）。旧版可能是 currentUser 或 perMachine 安装；卸载时若出现 UAC 提示，点“是”。
3. 如果卸载向导询问是否保留用户数据，**选保留/不删除**。用户数据默认在 `%APPDATA%\com.researchreader.app`（见 §8），不在安装目录里。
4. 再按 §3 安装 {{VERSION}}。
5. 启动后：旧文献、设置、API Key 与旧标注一般应还在（同一个 `com.researchreader.app` 标识与数据目录）。如果系统里同时残留旧版卸载项，建议只保留 {{VERSION}}。

**从 v0.6（或更早）升级到 v0.7 的界面/交互变化（请知悉）**：

- **左栏主导航**不再有“设置”条目：只剩 文献库 / 积累，设置改为左栏最底部的小齿轮图标按钮；阅读器内仍然没有设置入口（先返回文献库，再点齿轮）。
- 划词后改为在**选区旁出现悬浮工具条**：下划线 / 高亮 / 想法。点一下添加，**再点同一按钮可取消**；“想法”在弹层里输入并保存。右侧「精读助手」原本 quote 下方的下划线 / 高亮 / 笔记三按钮已移除（标注 tab 的列表、跳转、删除仍保留）。
- 设置新增「**阅读**」tab：讲解显示方式可选 **逐层显示（默认）** 或 **一次显示全部**。一次显示全部时，划词后自动同时请求高难词与整句解析，不再显示“还不理解？看整句解析”按钮。
- **全文翻译**改为先选页：提醒弹窗之后出现“选择要翻译的页面”对话框（逐页勾选；可“只译正文（跳过参考文献）”“全选”“清空”，并显示预计 token 与**预估费用**（高峰 / 空闲，以官方账单为准））。翻译完成后只显示**纯译文（按页分页）**，**没有双语对照，也没有“查看原文”按钮**；要对照原文请切回原文视图。翻译按整页进行，不能只译半页；缓存命中的页不重复计费。
- 全新配置 / 新安装的默认模型改为 `deepseek-flash`（已有配置不受影响）。
- 若你从 v0.5 或更早版本直接升到 v0.7：界面以 §7 的当前说明为准（v0.6 已有统一侧栏、积累、文件夹、自动标题、标注、查词、护眼、快捷键与全文翻译）。

**想完全隔离、不碰旧数据**：安装前不要卸载旧版也行——启动前设置环境变量 `RESEARCH_READER_DATA_DIR` 指向一个新目录即可（见 §8），这样新版本用全新数据；或者直接用便携版。

说明：升级/覆盖安装、保留旧数据的端到端流程本次**未实测**（not_run）；以上是基于同一 identifier、同一数据目录与旧版卸载向导的保守步骤。

---

## 5. 如果双击安装仍不成功

按顺序试：

1. 右键 `{{INSTALLER_NAME}}` → **以管理员身份运行**（绕过 UAC 弹窗没出现/没点“是”的情况）。
2. 检查杀毒软件/安全软件是否拦截了安装器或 NSIS 释放临时文件；临时放行后重试。
3. 确认 C 盘和 `%TEMP%` 有足够空间；可清理 `%TEMP%` 后再试。
4. 确认旧版已卸载（§4），避免同 identifier 残留冲突。
5. 使用便携版（§6）——解压后直接运行 `research-reader.exe`，不经过安装器，是最低摩擦的备用路径。
6. 仍不行：请保留错误截图/报错原文（例如 “Error writing temporary file”），连同 Windows 版本反馈给构建者。

---

## 6. 便携版（免安装备用）

1. 解压 `{{PORTABLE_NAME}}` 到一个你信任的目录（例如 `D:\ResearchReader\`）。
2. 双击其中的 `research-reader.exe`（同目录另有 `PORTABLE-README.txt`）。
3. 便携版不写 `Program Files`、不创建快捷方式；也不附带 WebView2 引导安装，需要系统已有 WebView2 Runtime（Windows 11 通常自带；没有时从微软官网装 Evergreen Runtime）。
4. 默认同样使用 `%APPDATA%\com.researchreader.app` 作为数据目录。想试验全新数据、不碰已有文献：

```powershell
$env:RESEARCH_READER_DATA_DIR = "D:\ResearchReaderData\v07-try"
.\research-reader.exe
```

（同一个 PowerShell 窗口里启动的程序都会用这个数据目录；关掉窗口/重启资源管理器后环境变量不保留。）

5. 便携版也是未签名文件，SmartScreen 同样可能提示“更多信息 → 仍要运行”。

---

## 7. 首次启动与 v0.7 新流程

### 7.1 首次启动：连接 AI 服务

全新数据目录（或全新 profile）第一次启动时，会先出现一张 **“先连接你的 AI 服务”** 全屏引导卡片：

- **接口地址**（默认占位 `https://api.deepseek.com`）
- **模型名称**（默认占位 `deepseek-flash`）
- **密钥**（密码框，只保存在本机）
- 按钮：**保存并开始** / **测试连接**

连接成功后才能进入主界面。若本机已有旧的 provider 配置（同一 `com.researchreader.app` 数据目录），会跳过引导直接进入文献库。

### 7.2 左栏（统一侧栏）

- 两个主入口：**文献库**、**积累**；当前视图的入口有钴蓝高亮。
- **设置**不在主导航里：它在左栏最底部，是一个小齿轮图标按钮（`aria-label` / 提示为“设置”）；点击进入设置视图。
- 左栏中段是**文件夹**：全部 / 未分组 / 自建文件夹 / 新建；可以新建、重命名、删除（删文件夹不删文献）、移动文献。
- **没有“阅读”一级导航**：点开一篇文献后进入二级阅读器，阅读器没有应用侧栏，也没有设置入口。

### 7.3 文献库（主界面）

- 顶部是“文献库”标题与“共 N 篇 本地保存”副标题，导入 PDF（也可把 PDF 拖进窗口）、搜索、排序。
- “最近阅读”横幅显示最近打开的一篇，可点“继续阅读”。
- 文档行：点击进入阅读；行内的 ⋯ 菜单可重命名、移动文件夹、复制标题、删除（有确认）。
- 自动识别并修正标题：导入时取 PDF 元数据/启发式建议标题；你重命名后不会被覆盖。
- 空库 / 空文件夹都有空态提示与导入入口。

### 7.4 阅读器

- 顶栏：返回（`#reader-back`）、文档标题、缩放 − 值 +、适应、护眼、翻译、标注。
- 快捷键：`Ctrl + +` / `Ctrl + -` / `Ctrl + 0`（恢复 100%）；位置记忆。
- 正文：白纸 PDF 画布；已保存的下划线 / 高亮 / 笔记会画在文字上。
- **划词：悬浮工具条 + 精读助手**。用鼠标拖选一段英文 → 选区旁出现悬浮工具条，右侧同时滑出「精读助手」面板：
  - 工具条有三个按钮：**下划线**、**高亮**、**想法**。点下划线 / 高亮即保存，**再点同一个按钮可取消**（状态与原文画线、顶栏标注计数同步）；“想法”会弹出输入框，填写后保存 / 可删除。
  - 划词**不会自动保存任何标注**；悬浮工具条停在选区旁，直到你点击别处、按 `Esc` 或重新划选。
  - **逐层显示**（默认）：先给这段文字里的**高难词**与中文语境义；点 **“还不理解？看整句解析”** → 句意 / 句式结构 / 写作解析（带写作场景标签）。
  - **一次显示全部**（设置 → 阅读 里切换）：划词后自动同时请求高难词与整句解析，直接全部显示，没有“看整句解析”按钮；请求失败仍可重试。
  - 选中词 → 查词浮层（中文释义）。
  - 按 `Esc` 或点面板右上角 × 关闭；顶栏「标注」按钮可打开标注 tab，跳转或删除标注。
  - 右键文本可复制 / 取消选择。
- **全文翻译**：默认关闭。点顶栏“翻译” → 先自读提醒 → 确认 → **“选择要翻译的页面”对话框**：
  - 逐页勾选（默认一页都不选）；参考文献页带标注；无文本 / 不可用的页会说明且不可选。
  - 快捷按钮：**只译正文（跳过参考文献）**、**全选**、**清空**；下方显示“已选 N 页 / 共 M 页；跳过 K 页参考文献”与**预估费用**（“预计输入约 X tokens · 输出约 Y tokens”；“预估费用：高峰约 ¥… · 空闲约 ¥…（以官方账单为准）”；估算只算待译的新块，缓存命中不计费）。
  - 点开始后显示进度层；全部成功才进入**纯译文**视图。失败会显示中文错误并可重试 / 取消，不会打开半成品译文。
  - **译文视图是单语、按页分页**：没有双语对照，也没有“查看原文”，用顶栏的 原文 / 译文 切换即可回原文视图；译文里不能划词精读。翻译使用你配置的 AI key。
- 没配 AI（或网络/密钥有问题）时：精读面板会显示错误原因与“重试”；**本地阅读、翻页、缩放、标注不受影响**。

### 7.5 积累

- **词汇本** / **句式本** 两个 tab；有搜索、标签筛选、复制、删除。
- 词汇本来自讲解卡里的 ☆ 收藏；句式本来自整句解析里的收藏。带原句、来源、页码、日期。
- 空状态会提示“还没有收藏的词汇/句式”。

### 7.6 设置（4 个 tab，从左侧底部齿轮进入）

- **AI 服务**：接口地址、模型、API 密钥、保存、测试连接；显示已配置/未配置。新配置默认模型 `deepseek-flash`。
- **阅读**：讲解显示方式 —— **逐层显示（默认）** / **一次显示全部**。选择立即生效并保存在本机（`rr.v07.coachMode` = `step` / `all`）。
- **数据**：导出备份、清空工作区、彻底清空等（危险操作要二次确认）。
- **关于**：版本号等；确认看到 **{{VERSION}}**。

### 7.7 推荐试用顺序

1. 启动 → 看到“先连接你的 AI 服务”引导（默认模型名 `deepseek-flash`）。没有 key 可先不填，点“保存并开始”看是否被引导拦住（首次必须连接一次）；有 DeepSeek key 时填 DeepSeek 地址/模型/key → 保存并开始。
2. 进入文献库空态：看左栏两个主入口（文献库 / 积累）、底部小齿轮（设置）与导入卡片。
3. 点左栏底部齿轮 → 设置四个 tab（AI 服务 / 阅读 / 数据 / 关于）各点一遍；在「阅读」里试一次“一次显示全部”→ 再切回“逐层显示”；点左栏“文献库”回来。
4. 点左栏“积累”→ 词汇本 / 句式本空态 → 点“文献库”回来。
5. 导入 `app\fixtures\single-column.pdf` 或你自己的 PDF → 点文档行打开阅读 → 缩放一下 → 拖选一段英文。
6. 看选区旁的悬浮工具条与右侧「精读助手」：点“下划线”→ 再点一次取消 → 点“高亮”→ 点“想法”写一条并保存；切到“一次显示全部”再划选一次，看是否自动给出整句解析。
7. 关闭面板（Esc），再点顶栏“标注”看标注 tab：可跳转、删除。
8. 关闭 app 再打开（或重新点开这篇文献）：确认标注还在。
9. （可选）点顶栏“翻译”→ 提醒 → 弹出选页对话框：看参考文献标记、快捷按钮、预估费用；取消关闭，或勾选页面后走一次真实翻译（需要有效 key）：确认结果是纯译文、没有“查看原文”。
10. 设置 → 关于：确认版本 {{VERSION}}。

---

## 8. 数据、卸载与清理

- **默认数据目录**：`%APPDATA%\com.researchreader.app`（即 `C:\Users\<你>\AppData\Roaming\com.researchreader.app`）。文献库、文件夹、设置、API Key、标注、收藏、翻译缓存都保存在这里。
- **自定义数据目录**：设置环境变量 `RESEARCH_READER_DATA_DIR` 指向一个绝对路径后再启动；便携版与安装版都支持。
- **导出 / 清空**：设置 → 数据；另有“彻底清空”危险操作，需要确认。
- **卸载（安装版）**：Windows 设置 → 应用 → 已安装的应用 → ResearchReader → 卸载；或开始菜单里的卸载入口；也可运行 `C:\Program Files\ResearchReader\uninstall.exe`。perMachine 安装会需要 UAC。
- **卸载后数据**：卸载程序通常只移除程序目录与快捷方式；如果你要彻底清理，请手动删除 `%APPDATA%\com.researchreader.app`（这会永久删除文献、标注、设置与 API Key）。若想保留数据，不要删它，之后重装仍可使用。
- **便携版**：直接删除解压目录即可；数据清理同上。

---

## 9. 本次已验证 / 未验证

**已验证（打包脚本静态检查，全部通过；明细见 `package-artifact-evidence.json` 的 `checks`）**

- 生产构建成功（`app\scripts\package.ps1` → `npm run tauri build`，exit 0），产物由本次构建重新写出。
- `app/package.json`、`app/src-tauri/tauri.conf.json`、`app/src-tauri/Cargo.toml` 版本一致为 {{VERSION}}。
- 窗口标题 `ResearchReader`、默认 1320×840、最小 1100×720；NSIS `installMode=perMachine`；WebView2 `embedBootstrapper`。
- 生成的 `installer.nsi`：`!define INSTALLMODE "perMachine"`、`RequestExecutionLevel admin`。
- 安装器与主程序的 PE 版本信息：`ProductName=ResearchReader`，`ProductVersion={{VERSION}}`，`FileVersion={{VERSION}}`。
- Authenticode：安装器与 exe 均为 `NotSigned`（unsigned，未伪造任何签名）。
- 交付文件 SHA-256 与 `SHA256SUMS.txt` 的 2 行一致；便携 zip 含 `{{EXE_NAME}}` 与 `PORTABLE-README.txt`。
- 运行时探针（生产 exe，独立空数据目录 + 独立 WebView2 profile + 独立 CDP 端口）：首次引导 → 绕过后的空文献库 → 左栏主导航只有 文献库 / 积累（设置不在主导航，位于左栏底部齿轮按钮，提示为“设置”）→ 点齿轮进入设置，四个 tab（AI 服务 / 阅读 / 数据 / 关于）都能打开；「阅读」tab 的 逐层显示 / 一次显示全部 可切换，且 `rr.v07.coachMode` 存入本机 → 积累两 tab 空态 → 导入 PDF → 阅读器（无侧栏、无设置入口）→ 真实鼠标拖选 → 选区旁出现悬浮工具条（下划线 / 高亮 / 想法）→ 点下划线保存、再点取消；点高亮保存；点想法弹层保存 → 精读助手出现（无 provider 时的错误态 + 重试）→ 切到“一次显示全部”后划词自动请求词与句（无 key 时为可重试错误态，不再有“看整句解析”按钮）→ 标注 tab 有记录、Esc 关闭 → 重载后标注仍在 → 点“翻译”→ 提醒 → “选择要翻译的页面”对话框（逐页勾选、只译正文 / 全选 / 清空、参考文献标记、预估费用文案）→ 取消关闭；并确认不存在双语 / “查看原文”控件 → 900×650 窄窗无横向溢出；全程无未捕获异常、无 console/log error；并校验钴蓝主题 token（`--v7-cobalt` = `#2448ff` 等）、激活导航与主按钮文字对比度（≥ 4.5）。截图与 `runtime-probe.json` 在证据目录 `runtime/` 下。
  - **注意**：探针的隔离数据目录里没有配置 API Key；因此它验证的是精读面板的**出现**与**未配置 AI 时的错误态**，以及翻译选页对话框 / 预估费用，不发起真实模型请求。真实 AI 讲解与翻译链路由 lead 在开发实例（带真实密钥）里另测。

**未验证（not_run，如实声明）**

- 没有点开/运行本安装器（没有做无人值守或静默安装）；没有安装到 `Program Files` 后启动已安装副本。
- 没有在干净的 Windows 10/11 虚拟机里做安装/卸载/升级验证；没有验证 UAC 与 SmartScreen 的弹窗表现。
- 没有测试卸载程序、开始菜单/桌面快捷方式、WebView2 引导器安装。
- 没有做代码签名（unsigned；未使用 SignPath，未配置签名密钥）。
- 运行时探针没有配置 AI 服务，未测真实划词讲解响应质量、收藏、查词、全文翻译执行等需 AI 的链路；翻译只验证了选页对话框、费用估算与取消（未走真实翻译）。这些由 lead 在开发实例里以真实 key 验证。
- 没有实测“覆盖旧版安装”的数据保留端到端流程（§4 为设计说明）。

---

## 10. 证据与复现

证据目录：`docs/evidence/v0.7-ui/package/`

- `package-artifact-evidence.json` / `artifact-evidence.json`：打包静态检查与产物哈希（同一内容）。
- `build.log`：本次 `app\scripts\package.ps1` 的完整构建日志（起止时间、exit code、stdout/stderr）。
- `runtime/`：运行时探针的 `runtime-probe.json`、`runtime-probe.log`、`runtime-launch.json`、截图。
- `package-evidence.md`：本轮打包 + 运行时探针的人读汇总。
- 另存：生成的 `generated-installer.nsi`。

复现命令（在仓库根目录执行）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File app\scripts\release\package-v07.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File app\scripts\release\run-v07-runtime-probe.ps1
```

补充检查（可选）：

```powershell
Get-AuthenticodeSignature ".\{{INSTALLER_NAME}}" | Format-List Status, StatusMessage
(Get-Item ".\{{INSTALLER_NAME}}").VersionInfo | Format-List ProductName, ProductVersion, FileVersion
```

说明：`package-v07.ps1 -SkipBuild` 只用于复用已有构建产物做静态复检（本次正式交付未使用）；日常交付请直接运行上面的完整命令。GitHub Release 的签名/证明流程是另一条线，见 `docs/release-signing.md`，与本次本地交付包无关。
