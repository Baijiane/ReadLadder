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

把交付目录放到一个可写位置，例如 `%USERPROFILE%\Downloads\v0.5`，然后在 PowerShell 里：

```powershell
cd "$env:USERPROFILE\Downloads\v0.5"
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
4. 进入 NSIS 安装向导（界面为英文，产品名 ResearchReader）：选组件/目录（默认 `C:\Program Files\ResearchReader`）→ Install → Finish。
5. 安装完成后，从开始菜单或桌面快捷方式启动 **ResearchReader**；也可以直接以管理员身份运行 `C:\Program Files\ResearchReader\` 下的主程序。
6. 首次启动会直接进入 v0.5 的“文献库”视图（全新数据目录时为空态）。试用流程见 §7。

**为什么是 perMachine**：v0.3 的 currentUser 安装器在这台机器上双击时报过 `NSIS Error: Error writing temporary file`（NSIS 往用户可写临时目录释放安装文件失败）；而以管理员身份启动后安装成功。v0.4 起改为 perMachine：双击即请求 UAC，安装进程在管理员上下文里运行并写入 `Program Files`。所以本版本**不再支持普通用户权限安装**；如果点 UAC“否”，安装不会开始。

> 诚实说明：本次打包没有实际点击/运行安装器，也没有做干净虚拟机安装验证（见 §9）。上面的步骤来自已生成的 `installer.nsi` 静态证据与上一轮的 perMachine 决策；若你安装时仍遇到失败，请走 §5 的备用办法。

---

## 4. 已装过旧版？升级 / 先卸载

如果你这台机器之前装过旧版（0.1.0 的 p7 版或 v0.4 UI 预览版）：

1. 先完全退出正在运行的 ResearchReader（确认任务栏/托盘里没有它）。
2. 打开 **设置 → 应用 → 已安装的应用**，找到 ResearchReader，点 **卸载**（卸载向导也是英文，按提示完成）。旧版可能是 currentUser 或 perMachine 安装；卸载时若出现 UAC 提示，点“是”。
3. 如果卸载向导询问是否保留用户数据，**选保留/不删除**。用户数据默认在 `%APPDATA%\com.researchreader.app`（见 §8），不在安装目录里。
4. 再按 §3 安装 {{VERSION}}。
5. 启动后：旧文献、设置、API Key 和旧高亮一般应还在（同一个 `com.researchreader.app` 标识与数据目录）。如果系统里同时残留旧版快捷键或两个版本的卸载项，建议只保留 0.5.0。

**v0.5 的一个行为变化（请知悉）**：旧版划词后会立刻把选区存成一条高亮；v0.5 **不再自动保存高亮**。划词只会弹出讲解卡；想要保存这处高亮，请点卡片上的“高亮这句”按钮（每处只保存一次；按钮有“已保存/不可用”等状态）。旧高亮照常显示在文档里。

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
$env:RESEARCH_READER_DATA_DIR = "D:\ResearchReaderData\v05-try"
.\research-reader.exe
```

（同一个 PowerShell 窗口里启动的程序都会用这个数据目录；关掉窗口/重启资源管理器后环境变量不保留。）

5. 便携版也是未签名文件，SmartScreen 同样可能提示“更多信息 → 仍要运行”。

---

## 7. 首次启动与 v0.5 新流程

**全新数据目录启动时**：直接进入文献库空态（提示导入 PDF / 拖入 PDF），没有旧版的新手引导弹层。

**左侧窄栏（v0.5 新增）**：

- 三个入口：**文献库**、**阅读**（还没有打开文献时不可用/禁用）、**设置**；当前视图的入口会高亮，窄屏下仍保留。
- 打开文献后“阅读”入口可用；左上角的返回按钮与设置齿轮入口保持可用。

**文献库**：

- 导入 PDF：点“导入 PDF”按钮（或空态里的导入按钮）；也可把 PDF 拖到窗口。支持本地 PDF。
- 可按标题搜索/排序（最近、标题）；点文档列表中的一行进入阅读视图。
- 这里也会显示 AI 配置提示（未配置时的提示条）和最近一次操作/错误信息。

**阅读**：

1. 顶栏：返回、文档标题、缩放（− / 百分比 / + / 适应宽度）。
2. 在正文 PDF 上用鼠标**拖选一段英文**（普通拖选即可）。
3. 松手后底部弹出 **划词讲解卡**：
   - 首先给出这段文字里的高难词（词条 + 中文语境义）；如果没有识别到高难词，会有相应提示。
   - 点 **“还不理解？看整句解析”**：得到 句意 / 句式结构 / 写作解析 三段。
   - 想保存这处高亮：点卡片上的 **“高亮这句”**（v0.5 的保存动作只有这个；划词本身不再自动保存高亮，见 §4）。
   - 按 `Esc` 或点卡片右上角的 × 关闭。
4. 如果还没有配置 AI 服务（或网络/密钥有问题），卡片会显示错误原因和“重试”；**本地阅读、翻页、缩放不受影响**。

**设置（3 个 tab）**：

- **AI 服务**：API 地址（默认 `https://api.deepseek.com`）、模型（默认 `deepseek-chat`）、API 密钥（密码框；已保存时留空表示不修改）。保存后可用“测试连接”检查；配置状态会显示“已配置/未配置”。
- **数据**：导出备份、清空工作区、彻底清空等（危险操作需要二次确认）。
- **关于**：版本号等；确认看到 **{{VERSION}}**。

**推荐试用顺序**（本地、无需先配 AI）：

1. 启动 → 看到文献库空态与左栏三入口。
2. 依次点 左栏“设置”→ 三个 tab；先别填 key，回到文献库。
3. 导入 `app\fixtures\single-column.pdf` 或你自己的 PDF；打开阅读 → 缩放 → 拖选一段英文，看到划词讲解卡。
   - 没配 AI 时看到错误提示和重试属正常（此时不会出现真实讲解）。
4. 设置 → AI 服务：填 API 地址/模型/密钥 → 保存 → 测试连接。
5. 回到阅读，再拖选 → 看高难词 → “还不理解？看整句解析”；可选点“高亮这句”。
6. 设置 → 关于：确认版本 {{VERSION}}。

---

## 8. 数据、卸载与清理

- **默认数据目录**：`%APPDATA%\com.researchreader.app`（即 `C:\Users\<你>\AppData\Roaming\com.researchreader.app`）。文献库、设置、API Key、高亮都保存在这里。
- **自定义数据目录**：设置环境变量 `RESEARCH_READER_DATA_DIR` 指向一个绝对路径后再启动；便携版与安装版都支持。
- **导出 / 清空**：设置 → 数据；另有“彻底清空”危险操作，需要确认。
- **卸载（安装版）**：Windows 设置 → 应用 → 已安装的应用 → ResearchReader → 卸载；或开始菜单里的卸载入口；也可运行 `C:\Program Files\ResearchReader\uninstall.exe`。perMachine 安装会需要 UAC。
- **卸载后数据**：卸载程序通常只移除程序目录与快捷方式；如果你要彻底清理，请手动删除 `%APPDATA%\com.researchreader.app`（这会永久删除文献、高亮、设置与 API Key）。若想保留数据，不要删它，之后重装仍可使用。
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
- 运行时探针（生产 exe，独立空数据目录 + 独立 WebView2 profile + 独立 CDP 端口）：左栏三视图、空态、设置三 tab、导入 PDF、真实鼠标拖选→划词卡、无未捕获异常、无横向溢出；截图与 `runtime-probe.json` 在证据目录 `runtime/` 下。
  - **注意**：探针的隔离数据目录里没有配置 API Key；因此它验证的是划词卡的**出现**与**未配置 AI 时的错误态**，不是真实模型回答。真实 AI 讲解链路另在开发实例（带真实密钥）里由 lead 验证。

**未验证（not_run，如实声明）**

- 没有点开/运行本安装器（没有做无人值守或静默安装）；没有安装到 `Program Files` 后启动已安装副本。
- 没有在干净的 Windows 10/11 虚拟机里做安装/卸载/升级验证；没有验证 UAC 与 SmartScreen 的弹窗表现。
- 没有测试卸载程序、开始菜单/桌面快捷方式、WebView2 引导器安装。
- 没有做代码签名（unsigned；未使用 SignPath，未配置签名密钥）。
- 运行时探针没有配置 AI 服务，未测真实划词讲解响应质量、未测网络错误/重试的完整组合；没有测试“还有高难词”以外的边界数据。
- 没有实测“覆盖旧版安装”的数据保留端到端流程（§4 为设计说明）。

---

## 10. 证据与复现

证据目录：`docs/evidence/v0.5-ui/package/`

- `package-artifact-evidence.json` / `artifact-evidence.json`：打包静态检查与产物哈希（同一内容）。
- `build.log`：本次 `app\scripts\package.ps1` 的完整构建日志（起止时间、exit code、stdout/stderr）。
- `runtime/`：运行时探针的 `runtime-probe.json`、`runtime-probe.log`、`runtime-launch.json`、截图。
- `package-evidence.md`：本轮打包 + 运行时探针的人读汇总。
- 另存：生成的 `generated-installer.nsi`。

复现命令（在仓库根目录执行）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File app\scripts\release\package-v05.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File app\scripts\release\run-v05-runtime-probe.ps1
```

补充检查（可选）：

```powershell
Get-AuthenticodeSignature ".\{{INSTALLER_NAME}}" | Format-List Status, StatusMessage
(Get-Item ".\{{INSTALLER_NAME}}").VersionInfo | Format-List ProductName, ProductVersion, FileVersion
```

说明：`package-v05.ps1 -SkipBuild` 只用于复用已有构建产物做静态复检（本次正式交付未使用）；日常交付请直接运行上面的完整命令。GitHub Release 的签名/证明流程是另一条线，见 `docs/release-signing.md`，与本次本地交付包无关。
