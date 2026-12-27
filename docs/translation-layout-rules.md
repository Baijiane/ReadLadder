# v0.8 版式翻译规则（OCR 版式翻译后端）

本文档描述 v0.8 新增的**版式翻译**（layout translation）后端：OCR 富版式识别、块过滤、参考文献页识别、
页面级缓存、计费/估算与翻译校验规则。维护代码时请同步更新本文档；规则常量与函数都在
`app/src-tauri/src/layout_translation.rs`（下称 `layout`），参考文献信号复用
`app/src-tauri/src/translation.rs`（下称 `translation`）的 `pub(crate)` 规则。

> 旧的段落翻译（`translation_plan_cmd` / `run_translation_cmd` / `get_translation_view_cmd`）完全保留、行为不变；
> 本文档只覆盖新命令 `layout_translation_plan_cmd` / `layout_translation_run_cmd` 与 coach 的 `sentence.translation`。

## 1. 术语

| 术语 | 含义 |
| --- | --- |
| OCR 页 / pageIndex | **0-based** 页索引（`0..total_pages-1`）；`pageNumber = pageIndex + 1`（面向用户） |
| referencePages | **0-based** 参考文献页列表；只做标记，**不阻止**用户主动选择翻译它们 |
| `layoutOk` | 该页 OCR 版式是否可信、是否允许翻译。`false` 的页在 plan 里仍列出并给出 `note`，在 run 里 `blocks=[]` 并回显 `reason` |
| eligible | 该页 `layoutOk=true` 且块分类为 `translatable=true` 的块（字符数 `charCount` 也只算这些块） |
| cached / new | 命中/未命中**译文缓存**的可译块数量（不是 OCR 缓存；OCR 缓存看 `ocrCached`） |
| `ocrCached` | 本次 plan/run 是否直接读取了已有的 OCR 结果（`data_dir/ocr/<key>.json`） |
| `ocrCostCny` | 文档 OCR 总价 = `round(total_pages × 1.5 / 1000, 4)`（42 页 = 0.063）；不是本次增量，也不扣缓存 |

## 2. 命令契约

两个命令都在 `app/src-tauri/src/lib.rs` 注册，返回结构以 `#[serde(rename_all = "camelCase")]` 序列化；
请求结构也接受 camelCase（Tauri 命令参数结构体）。未知字段被 serde 默认忽略。

### `layout_translation_plan_cmd(request)`

Rust：`layout_translation_plan_cmd(state: tauri::State<'_, AppState>, request: layout_translation::LayoutPlanRequest) -> Result<LayoutPlan, String>`。

```jsonc
// 请求（JS 传 { request: {...} }）
{ "requestId": "任意字符串（原样回显）", "documentId": "doc_...", "targetLanguage": "zh-Hans" }
// 返回（Ok）
{
  "requestId": "...",                 // 额外回显字段，UI 可忽略
  "planId": "layout-<24 hex>",        // 见 §8，同一文档/目标/模型/OCR 结果的稳定指纹
  "documentId": "doc_...",
  "targetLanguage": "zh-Hans",
  "ocrPages": 42,                     // 数字：OCR 覆盖总页数（不是数组）
  "ocrCostCny": 0.063,
  "ocrCached": false,
  "referencePages": [20, 21, 22, 23, 24],   // 0-based
  "pages": [{                         // 覆盖 0..=total_pages-1（42 项）
    "pageIndex": 0, "pageNumber": 1,
    "charCount": 1098, "eligibleBlocks": 3, "cachedBlocks": 0, "newBlocks": 3,
    "estimatedInputTokens": 275, "estimatedOutputTokens": 412,
    "isReference": false, "layoutOk": true, "note": null   // note 省略/null 当 layoutOk=true
  }],
  "warnings": ["第 26 页有 3 处无标签续行，已并入上一块。"]
}
```

- `Err(String)` 只用于无法产生 plan 的硬错误：`requestId` 可为空／任意串（仅回显）；`documentId` 为空 → `缺少文档 ID（documentId）。`；`targetLanguage` 只接受空、`zh-Hans`、`zh-CN`（不区分大小写），其余 → `目前仅支持翻译为简体中文（zh-Hans）。`；文档不存在 → `未找到文档，可能已被删除。`；AI 配置缺失/密钥缺失 → `尚未配置可用的 AI 服务，请先到设置里填写并保存 AI 密钥后再翻译。`；OCR 失败 → 中文错误消息（§4.3）；`total_pages==0` → `文档没有可翻译的页面。`。
- `pages` 必须覆盖**全部**页：`total_pages = max(OCR.page_count, OCR.pages.length, max(page.index+1), documents.page_count)`。
- `layoutOk=false` 页：`eligibleBlocks=cachedBlocks=newBlocks=charCount=estimated*=0`，`note` 说明原因（§7）。
- `referencePages` 仅标记参考页；`isReference=true` 的页仍可能有 `eligibleBlocks>0`（例如 References 标题页的可译标题/声明），或为 0（纯条目页）。

### `layout_translation_run_cmd(request)`

Rust：`layout_translation_run_cmd(state, request: layout_translation::LayoutRunRequest) -> Result<LayoutRunOutcome, String>`。
**不会返回 `Err` 表示业务失败**：所有业务错误放在 `status/message` 里（UI 对 `status !== "success" && status !== "partial"` 抛 `Error(outcome.message)`）。

```jsonc
{ "requestId": "...", "documentId": "doc_...", "targetLanguage": "zh-Hans", "pages": [1, 2, 25] } // 0-based，可乱序/重复（会排序去重）
// 返回
{
  "requestId": "...",
  "status": "success",                // success | partial | invalid_request | not_configured | ocr_error | provider_error | invalid_output
  "message": "仅失败时有值（中文）",
  "pages": [{
    "pageIndex": 1, "pageNumber": 2, "layoutOk": true,
    "blocks": [{
      "blockId": "lay-01-003-f557e99b21", "kind": "title",
      "x": 0.1, "y": 0.05, "w": 0.85, "h": 0.03,   // 0..1 归一化坐标（左上角 + 宽高）
      "sourceText": "Introduction",
      "translation": "引言",                          // translatable=false 或失败时 null
      "translatable": true,
      "reason": null                                 // skip/失败原因（中文）
    }]
  }],
  "stats": { "pages": 3, "translatedBlocks": 10, "cachedBlocks": 0, "skippedBlocks": 12, "ocrCached": true, "ocrCostCny": 0.063 },
  "warnings": []
}
```

- `pages` 输出只包含本次请求的页（排序去重后），**每页输出全部分块**（包含不可译块，便于叠层渲染 / 调试）；`blocks` 顺序 = OCR 阅读顺序。
- `layoutOk=false` 的页：`blocks=[]`，`reason=该页 note`（如 `版式识别失败（识别被截断），将跳过翻译。`），`stats.skippedBlocks` 不统计该页块。
- `layoutOk=true` 的页：`translatable=false` 的块 `translation=null`，且 `skippedBlocks` 计入它们；翻译失败的块也置 `translatable=false, translation=null, reason="翻译调用失败，已保留原文"`，并计入 `skippedBlocks`。
- `stats.skippedBlocks` = 已处理页中 `translatable=false` 的块数；`pages` = 输出页数。
- 部分失败（`partial`）：某批调用/校验失败后，该批块全部保留原文并计 skipped，**停止处理后续页**；若 `translatedBlocks + cachedBlocks > 0`，`status="partial"`、`message="部分页面翻译失败：<原因>"`、warnings 追加 `部分页面翻译失败，已保留成功翻译的内容；可重试未完成页面（已缓存块不会重复计费）。`；否则 `status` 为失败类（`provider_error` / `invalid_output` 等），`pages` 仍返回已成功/失败的部分（`stats` 如实）。
- `run` 自己也会 `ensure_ocr`（首次 run 前即使没 plan 过也能跑，OCR 结束后写入缓存）。
- 参数错误（`invalid_request`）：缺 `documentId`、targetLanguage 不支持、`pages` 空（`请至少选择一页再开始翻译。`）、页码越界（`页码超出文档范围：第 N 页（文档共 M 页）。`）、文档不存在。
- 配置缺失（`not_configured`）/读配置失败（`provider_error`）：见 §2 plan 消息。
- OCR 失败：`status="ocr_error"`，message 为 OCR 中文报错。
- 耗时参考：真实 42 页文档 OCR ≈ 11.5–12.9 s（同步阻塞在命令里；Tauri 命令在阻塞线程池执行，UI 显示「正在识别版式…」）；翻译 10 块（约 5000 字）≈ 7.9 s；缓存命中 plan ≈ 0.1 s、run ≈ 0.1 s。

## 3. OCR 请求与解析

### 3.1 请求（`ocr_http` / `run_ocr_request`）

- 端点：默认 `https://api.deepseek.com/v1/tools/ocr`；可用环境变量 `RR_OCR_ENDPOINT` 覆盖（测试用 mock，不要在生产设置）。
- 鉴权：`Authorization: Bearer <chat provider 的密钥>`（`credentials::get_provider(conn, "chat")` + `provider::read_provider_secret(key_ref)`）。
- 请求：`multipart/form-data`，手写 body（`reqwest` 未启用 multipart feature）：先 `purpose=rich_layout_recognition`，再 `file`（filename `document.pdf`，`application/pdf`）。PDF 字节来自 `import::read_document_pdf(conn, data_dir, document_id)`；`data_dir` 由 `AppState.data_dir` 传入。
- `timeout=240s`、`connect_timeout=30s`、UA `ReadLadder/0.8`；在独立 `std::thread` 里执行阻塞 HTTP（避免 Tauri runtime 中 block_in_place panic）。
- 返回 JSON 直接反序列化为 `OcrResponse`：`{id, object, created?, purpose, page_count?, pages:[{index, text, finish_reason}], usage}`；`pages` 为空视为失败。
- 错误消息（`http_failure_message` / send/parse）：401/403 → `AI 服务鉴权失败，请检查设置中的密钥是否正确。`；429 → `版式识别请求过于频繁（限流），请稍后再试。`；400/422 → `版式识别请求被拒绝（可能文档过大或格式不受支持），请稍后重试。`；其他状态/超时/网络/解析失败各有中文提示（§`ocr_http`、`run_ocr_request`）。

### 3.2 OCR 输出格式（实测 4 份样本）

DeepSeek OCR `rich_layout_recognition` 逐行输出（每页一个 `text` 字符串），例如：

```
<｜ref｜>title<｜/ref｜><｜box｜>[[92,49,441,68]]<｜/box｜> Introduction
<｜ref｜>text<｜/ref｜><｜box｜>[[92,123,470,204]]<｜/box｜> Many cancers remain refractory...
<｜ref｜>image<｜/ref｜><｜box｜>[[100,200,900,700]]<｜/box｜>
<｜ref｜>image_caption<｜/ref｜><｜box｜>[[80,700,920,760]]<｜/box｜> Fig. 1: CD4+ T cells control tumor growth...
(A) (top) Experimental design. (continuation line — no tag)
```

- 坐标 `[x1,y1,x2,y2]` 为 0..1000 归一化整数；文本在 `</box｜>` 之后。标签为 `<｜ref｜>label<｜/ref｜>`，分隔符是**全角** `｜`（U+FF5C）。
- 常见 label：`title`、`text`、`caption`、`image_caption`、`image_footnote`、`image`、`image_block`、`list`、`ref_text`、`header`、`footer`、`page_number`、`aside_text`、`page_footnote`、`table` 等。

### 3.3 解析规则（`parse_tagged_line` / `parse_ocr_page`）

1. 统一换行（CRLF/CR → LF）、去 BOM、逐行 `trim()`，**空行跳过**。
2. 以 `<｜ref｜>` 开头的行按标记行解析：
   - `label` = `<｜/ref｜>` 前文本，trim 后 1..40 字符、非空；
   - 坐标：`[[x1,y1,x2,y2]]` 必须存在且恰好 4 个有限 f64（整数/小数皆可）；`<｜box｜>` / `<｜/box｜>` 可缺失（视为容错，不算 malformed）；
   - 文本 = `</box>` 之后（若存在）trim 后的剩余；
   - 解析失败 → `malformed += 1`，该行**丢弃**（并进入 warnings：`第 N 页有 k 行版式标记无法解析，已忽略。`）。
3. **不带标签的非空行**一律视为续行，并入上一个块（`continuations += 1`）：上一块文本为空时直接赋值，否则用 `\n` 连接。这是刚需：真实 PDF 的 Fig. 1 / FIGURE 1 / FIGURE 5 图注后半段就是无标签行（如 `(A) (top) Experimental design...`）；空行后的续行也照常并入上一块。
4. 第一块之前的无标签行 → `orphan_lines`，丢弃 + warning（`第 N 页有 k 行无归属文本，已忽略。`）。
5. 块编号：`order` = 该页标记行的出现顺序（0 起）；`block_id = "lay-{page_index:02}-{order:03}-{sha256("{label}\n{text}")[..10]}"`（稳定，同一页同一块跨 run/plan 相同）。
6. 归一化坐标：`x=x1/1000`、`y=y1/1000`、`w=(x2-x1)/1000`、`h=(y2-y1)/1000`，各 clamp 到 `0.0..=1.0`。
7. 同一页重复 `index` 时只取第一次出现；`index` 越界或缺失时按数组位置兜底（`analyze_ocr`）；缺失页 → `layoutOk=false` + note `OCR 未返回该页内容，将跳过翻译。` + warning。

### 3.4 实测 OCR 异常（需保持兼容）

- `finish_reason=length` 截断：整页可能只有 3000–3600 行/字符不完整，或图注重复几百次；该页必须 `layoutOk=false`（§7）。
- 截断行：如 `<｜ref｜>image<｜/ref｜><｜box｜>[[296,635,309` → malformed，丢弃并在 warnings 中计数。
- `list` / `image` / `image_block` 常为空文本 → 解析后由过滤规则 skip。
- `ref_text` 可能误标正文（如 42p 第 32 页 4 条 ref_text 其实是分图说明 `(F) Growth of C10 tumors...`）；**不得**单凭少量 `ref_text` 判定参考文献页。

## 4. 块过滤规则（`classify_block`，白名单优先 + 启发式）

判定顺序**严格如下**（先命中先返回，`translatable=false` 时带中文 `reason`）：

1. 文本 trim 后为空 → `空文本，不翻译`。
2. label（小写）不在白名单 → 按 label 给原因：
   - `TRANSLATABLE_LABELS = ["title", "text", "caption", "image_caption", "image_footnote"]`（OCR 的图注实际是 `image_caption`（图题）与 `image_footnote`（分图说明/图注正文）；`caption` 兼容保留）。
   - `header` / `footer` / `page_number` / `aside_text` / `page_footnote` → `页眉、页脚或页边固定文字，不翻译`
   - `ref_text` → `参考文献内容，不翻译`
   - `image` / `image_block` / `table` / `chart` / `figure` → `图片、表格或图表内容，不翻译`
   - `list` → `列表/编号容器，不翻译`
   - 其它 → `非正文版式块，不翻译`
3. 跨页重复 running text：`normalize_repeat_key`（只保留字母数字并小写）后长度 ≥5 的块出现在 ≥3 个页面 → `跨页重复出现的固定文字，不翻译`（如每页重复的 `Author Manuscript` / 刊名）。
4. 页码文本：≤20 字符，去掉 `page `/`p. `/`p ` 前缀与 `- – — | ·` 后全为数字 → `页码，不翻译`（覆盖 OCR 把页码标成 `text`/`title` 的情况）。
5. 编号文献条目：`starts_numbered_entry`（`12. `、`12) `、`[12] ` 后必须有内容；1..=3 位数字）且（含 `pubmed`/`doi` 或 ≥1 个四位年份）→ `疑似参考文献条目，不翻译`。
6. 出版元数据（仅当块 ≤400 字；避免误伤正文）：`looks_like_publication_metadata` → `期刊、出版信息或 DOI/URL 等引用信息，不翻译`
   - 精确匹配的 front matter：`check for updates`、`edited by`、`reviewed by`、`specialty section`、`citation`；
   - ≤40 字且以 `received `/`accepted `/`published `/`revised ` 开头且含数字；
   - 含 `open-access` / `open access` / `creative commons` / `distributed under the terms` / `©`；
   - 去前导 `* # †` 空格后以 `correspondence` / `corresponding author` 开头；
   - NEEDLES（小写包含）：`doi:`、`doi.org/`、`http://`、`https://`、`www.`、`@`、`author manuscript`、`hhs public access`、`published in final edited form`、`available in pmc`、`pmc`、`pmid`、`copyright`、`all rights reserved`、`license`、`present address`、`current address`、`electronic address`、`biorxiv`、`medrxiv`、`preprint`；
   - `looks_like_journal_citation`：首词以 `.` 结尾、3..28 字符、首字母且后 100 字符内有四位年份（如 `Science. 2026 June 18; 392(6804): ...`、`Author Manuscript` 页的 `Nat Immunol. ...`）。
7. 作者单位：`looks_like_affiliation` → `作者单位/机构信息，不翻译`
   - 关键词：university / institute / department / laboratory / hospital / center / centre / college / school of / faculty / academy / national institutes of health / bethesda / usa / united states / china / germany / united kingdom / france / japan / korea / canada / australia / netherlands / switzerland；
   - 以 `\( ^{…} \)` 上标开头且（关键词命中 ≥1 或含 `;`）→ 是；
   - 否则若像散文句（§下）或 >200 字 → 否；否则关键词命中 ≥2 才算。
8. 作者名单：`looks_like_author_block` → `作者姓名，不翻译`
   - 若像散文句（≥2 个常见英语虚词，PROSE 见 `layout` 源代码）→ 否（正文里的行内上标不误杀）；
   - 上标 `\(` 计数 ≥2 且（逗号 ≥2 或含 ` and `）且 ≤600 字；
   - 或含 `et al.` 且 ≤160 字；
   - 或上标 ≥1、逗号 ≥1、≤160 字且不以 `.` 结尾。
9. 纯数学块：含 `\(`/`\[`/`$$` 且去掉数学段后字母 <8 → `以公式为主，不翻译`。
10. 字母（`is_alphabetic`）<3 → `纯符号、数字或过短内容，不翻译`。
11. 其余 → `translatable=true`。

> 调整规则时：优先改 `layout_translation::tests::classify_block_skips_noise_but_keeps_translatable_text` 和
> `real_ocr_samples_detect_reference_pages_and_layout_failures`（真实样本回放：`build/ocr-verify/*.json`）。
> 不要靠直接过滤 `ref_text` 或短块来「碰巧」修掉某个样本；先看它命中的哪条原因。

## 5. 参考文献页识别（`detect_reference_pages_ocr`）

输入：每页所有非空块文本按 `\n` 拼接后的 `page_texts`（0-based）。复用 `translation` 的：

- `is_reference_heading(line)`：标题白名单（`REFERENCE_TITLES`：References / Bibliography / References and Notes / Literature Cited / 参考文献 等，见 `translation.rs:86`），容忍可选编号（`7.` / `VII)` / `7、`）、尾部 `: ： . 。 ; ；`、前/后缀 `Author Manuscript`（PMC 运行页眉）；≤80 字符；拒绝以该词开头的普通正文。
- `page_reference_features(text)`：`RefPageFeat { chars, lines, ref_lines, pubmed, numbered, doi, years, paren_years }`；`pubmed` 计 `[pubmed`/`pmid` 次数；`doi` 计 `doi:`/`doi.org/`；`numbered` 数编号条目行；`ref_lines` = 含 pubmed/pmid/doi 标记或编号条目或括号年份的行数；`years` 数 19xx/20xx；`paren_years` 数 `(2020)`/`(2021a)` 等。
- `page_is_reference_continuation(f)`：空页 false；`lines<=4` 且「全部是 ref_lines」且（numbered/pubmed/doi 任一 ≥1）→ true（小页短参考表）；否则累计：
  `score = min(pubmed,4)*2 + min(numbered,7)*2 + min(doi,4)*2 + min(paren_years,5) + min(years/3,4)`
  `+ 2 if lines≥4 且 ref_lines/lines≥0.45` `+ 2 if ratio≥0.65` `+ 4 if years≥6 且 years*2≥lines`；`score ≥ 6` → true。

算法：

1. 逐页找 heading（任一整行命中，或整页 trim 后命中）。找到 `i` 后，`out.push(i)`，`j=i+1` 依次 `out.push(j)` 仅当 `j` 不是新 heading 且 `page_is_reference_continuation(feats[j])` 为 true；遇到正文/图注页停止；`i=j` 继续扫描（可识别第二段参考列表）。
2. 不通过 `ref_text` 数量单独判定；`page_texts` 只含 OCR 块文本（已去空/续行已并入），不混入页眉页脚之外的信息。
3. 实测验证：42p 用户文 → 0-based `[20,21,22,23,24]`（1-based 第 21–25 页，`References and Notes` 在第 21 页）；15p `fimmu` 文 → `[13,14]`（1-based 14–15）；`two-column.pdf` → `[]`。第 26 页 Figure legends（`Fig. 1: …`）未被判为参考页（其 `ref_lines` 与分数远低于阈值）；第 32 页 4 条 `ref_text` 也未误判（无标题且分数不够）。

## 6. 版式可用性（`layoutOk`）判定（`analyze_ocr`）

按顺序判（命中即 `layoutOk=false`、`blocks=[]`、带 `note`）：

1. `finish_reason == "length"` → `版式识别失败（识别被截断），将跳过翻译。`
2. `image_count > 300` 或（`tagged_lines > 300` 且 `image_count*3 > tagged_lines*2`）→ `版式识别失败（图片区域过多），将跳过翻译。`（实测三份截断样本的截断 OCR 都是 ~296–300 行 → image ≥300 或重复图注；这条阈值兜底非 length 的坏版式，正常两栏论文每页仅 0–15 个 image）
3. 页内 `normalize_repeat_key` 后长度 ≥10 的同一文本重复次数 ≥20 → `版式识别失败（图注重复异常），将跳过翻译。`
4. `malformed ≥ 30` 且 `malformed*2 ≥ tagged_lines` → `版式识别失败（版式标记解析失败过多），将跳过翻译。`
5. 没有任何非空文本 → `未识别到可用内容（可能为空白页或纯图片页），将跳过翻译。`
6. （缺页，见 §3.3-7）`OCR 未返回该页内容，将跳过翻译。`

警告（不影响 `layoutOk`）：malformed 行、continuations、orphan_lines、缺页、`第 N 页有…`；plan 的 `warnings` 汇总全部页提示，run 的 `warnings` 只保留被选中页的提示（并可能追加 partial 提示）。

> **OCR 非确定性**：同一 PDF 三次真实 OCR 的 `finish_reason=length` 页集合分别是 `{31,33,35}`（批量）、`{31,35}`（run#1）、`{31,33}`（run#2），以 1-based 计。plan/run 只依据**当次 OCR 原始响应**判断，绝不写死页码；OCR 结果写缓存后，后续 plan 用同一份缓存（结果稳定），直到缓存被清。删掉 `data_dir/ocr/<key>.json` 可重新识别。

## 7. 计划字段与估算（`build_plan_from_ocr` / `build_plan_from_ocr`）

- `total_pages = max(ocr.page_count, ocr.pages.len(), max(index+1), doc.page_count)`（`resolve_total_pages`）。
- 每页：`layoutOk` 时遍历块：可译块 → `eligible += 1`、`charCount += char_count(text)`（Unicode chars，非字节）；若 `translation_cache_key` 命中缓存 → `cachedBlocks += 1`，否则 `newChars += chars`。`newBlocks = eligible - cachedBlocks`。
- 估算（仅对**新块**）：`newBlocks>0` 时 `estimatedInputTokens=(newChars+3)/4`、`estimatedOutputTokens=(newChars*3/2+3)/4`；否则都为 0。`ΣestimatedInputTokens/OutputTokens` 与逐页 `newBlocks` 对应（不是旧的整篇平摊；旧 `translation_plan` 仍是旧的 snake_case 口径，互不影响）。
- `isReference = reference_pages.contains(pageIndex)`；`pageNumber=pageIndex+1`。
- `ocrCostCny(total_pages)`：`((total_pages as f64)*0.0015*10000).round()/10000` → 42 页 = `0.063`。
- `planId = "layout-" + sha256("{doc}|{lang}|{provider_id}|{model}|{LAYOUT_PROMPT_VERSION}|{total_pages}|{fingerprint}")[..24]`；fingerprint 逐步包含：每页 `page_index|layout_ok|blocks.len|`，每块 `block_id:translatable:sha256(text):x,y,w,h`（4 位小数）；`\n` 分隔。目标语言、模型、prompt 版本、OCR 结果任一变 → planId 变；OCR 缓存命中本身不影响 planId。
- `LAYOUT_PROMPT_VERSION = "layout-translation.prompt.v1"`（在 `layout_translation.rs` 顶部；改 prompt 文本时**必须**改这个版本号，旧译文缓存自动失效、planId 变化）。
- `warnings`：全部页 warning 汇总（总览，不带页码聚合；每条本身含「第 N 页」）。

## 8. 缓存

缓存都在 `data_dir`（应用数据目录，非数据库；Tauri `AppState.data_dir`）下，与文档 id / PDF SHA 关联。写入用 `.tmp` + rename；损坏/空缓存视为 miss，不报错。

### OCR 缓存：`data_dir/ocr/<key>.json`

- `key = documents.sha256`（小写，去空白；若空 → `doc-` + `sha256(document_id)[..16]`）。
- 内容：OCR API 原始响应 `OcrResponse`（`id/purpose/page_count/pages[{index,text,finish_reason}]/usage`）。
- 命中条件：文件存在、JSON 可解析、`pages` 非空；`ocrCached=true`。否则读 PDF → OCR → 写缓存（`ocrCached=false`）。
- 因为按文档 SHA 缓存，plan 与 run 共享同一份 OCR 结果（run 不会重复 OCR）。
- **清除方法**：删除 `data_dir/ocr/<sha>.json`（或整个 `ocr/` 目录）后重新 plan/run 会重新调用 OCR（重新计费，也可见到新的随机 layoutOk 结果）。

### 译文缓存：`data_dir/layout-translations/<hash>.json`

- 文件路径 hash：`sha256("{document_id}|{target_language}|{provider_id}|{model}")[..32]`；内容 `{ "version": 1, "entries": { "<cache_key>": "<译文>" } }`。
- `cache_key = sha256("{block_id}|{sha256(source_text)}|{prompt_version}|{provider_id}|{model}|{target_language}")`。
- 写入：每个 batch 成功后立刻 `save_translation_cache`（中途失败也不丢已成功批次；`partial` 后重试只译未缓存块，不重复计费）。
- 读取：plan 用于 `cachedBlocks/newBlocks/estimated*`；run 命中则直接填 `translation` 且 `cachedBlocks += 1`（`translatedBlocks` 只数本次新翻译成功数）；空字符串缓存视为未命中。
- 清除方法：删除 `layout-translations/` 下对应文件或整个目录（换模型/目标语言天然换文件换 key；改 prompt 必须 bump `LAYOUT_PROMPT_VERSION`）。

## 9. 翻译批次、prompt 与校验

### 9.1 分批

- 只对选中页（`layoutOk=true`）的可译块分批：按顺序装批，**每批 ≤8 块且 ≤6000 字符**；若首块本身 >6000 字符，仍单独成批（不拆块）。
- 缓存命中的块不进入批次。批次顺序 = 页面顺序 + 块顺序。

### 9.2 Prompt（`build_batch_prompt`）

- system/user 合并为单条 prompt（`provider::chat_completion(provider_row, secret, &prompt, 120_000, None)`；模型 `deepseek-chat`，base_url 用于 `/chat/completions`）。
- 输入：`[{"blockId":"...","kind":"...","text":"..."}]`（`batch_input_json`）。
- 要求：只输出严格 JSON `{"translations":[{"blockId":"...","text":"..."}]}`（不要 Markdown/解释）；`translations` 与输入 1:1 顺序一致（不遗漏/不增加/不重复/不改 blockId）；每块完整忠实通顺简体中文，不省略/概括/改写/合并/拆分；原样保留引用编号与括号数字、LaTeX 数学与上下标、基因/蛋白名、缩写、单位、数字、专名；学术书面语，不加原文没有的内容/译注/写作分析；若输入含参考/作者/页眉等非正文块，保守给出简短中文或保留原文，不补文献信息；用 `\n` 保留块内换行。
- 重试 prompt：附上次错误列表（最多前 12 条）+ 上次响应节选（≤1200 字符，`<previous_response>`），共最多 **3 次尝试**（`MAX_TRANSLATION_ATTEMPTS=3`，含首次）。

### 9.3 解析与校验（`parse_batch_response` / `validate_translation_text`）

- `extract_json_value`：先直接 `serde_json`；再去 ``` 围栏；再取第一个 `{` 到最后一个 `}` 之间的子串。模型输出前后有解释/围栏也能接受。
- 必须对象且 `translations` 为数组；每项对象含字符串 `blockId`（trim）与 `text`；重复 `blockId` → error；未知/多余 `blockId` → error（排序列出）；缺失 `blockId` → error；`translations` 之外字段忽略。
- 逐块校验：
  - 空（trim 后）→ `blockId「…」的 text 为空。`；
  - 原文非中文（`cjk_ratio<0.2`）而译文等于原文 → `…的译文与原文相同，疑似未翻译。`；译文无 CJK → `…的译文不含中文。`；
  - 译文长度 > 原文长度×4 + 160 → `…的译文长度异常（疑似混入非译文内容）。`；
  - 通过 → 返回 trim 后译文。
- 任何错误 → 汇总错误数组；`translate_batch` 用反馈重试；3 次都失败 → `BatchFailure{status:"invalid_output", message:"模型连续 3 次未按格式返回译文：<首条错误>"}`。provider 调用错误直接映射（不重试）：
  - `auth_error`→`AI 服务鉴权失败，请检查设置中的密钥是否正确。`；`rate_limited`→`AI 服务请求过于频繁（限流），请稍后再试。`；`timeout`→`AI 服务响应超时，请稍后重试。`；`network_error`→`无法连接 AI 服务，请检查网络后重试。`；`not_found`→`当前配置的 AI 模型不可用，请检查设置中的模型名称。`；`cancelled`→`翻译已取消。`；`parse_error`→`AI 服务返回了无法解析的结果，请稍后重试。`；其他 → `AI 服务调用失败（<class>），请稍后重试。`；状态均为 `provider_error`。

## 10. Coach `sentence.translation`（v0.8，`coach.rs`）

- `CoachSentence` 新增 `#[serde(default)] pub translation: String`（旧 JSON / 旧前端缓存缺此字段时反序列化为空串，不报错）。
- `meaning` 改为**解析**：用 1–3 句平实中文讲解句子在做什么/表达什么意思（不是逐字翻译）；`translation` 为**原句准确意思**：1–2 句完整忠实自然的中文翻译，≤240 字（`MAX_SENTENCE_TRANSLATION_CHARS`），保留原句逻辑关系与限定（让步/转折/因果/保留语气），不加入讲解、写作分析或摘要。`structure` / `writing` / `tags` 字段与规则不变。
- prompt：`sentence_task` 5 项（1 translation、2 meaning、3 structure、4 writing、5 tags）；`output_format` 增加 `"translation":"原句的准确中文意思"`。
- 校验：`translation` 缺失/非字符串/空白 → `translation 为空`；>240 字 → `translation 过长（N 字，上限 240）`；校验失败进入既有的一次反馈重试（总 2 次尝试）。
- 真实校验（2026-12-27，deepseek-chat，副本库）：`COACH_LIVE ms=1892 ok=true`，78 字译文 + 63 字解析 + tags 3 个，内容见 `docs/evidence/v0.8-ui/backend/coach-sentence-translation-live.txt`。

## 11. 修改指南 / 测试

- 改过滤启发式 → 先跑 `cargo test --offline --lib layout_translation::tests::`（17 个单测 + 2 个 ignored 真实测试），再跑全量 `--lib`。真实 OCR 样本回放测试 `real_ocr_samples_detect_reference_pages_and_layout_failures` 读 `build/ocr-verify/*.json`（42p/fimmu/two-column）；缺失时自动跳过，仍建议本地保留这些文件以便回归。
- 改 prompt → **同步 bump `LAYOUT_PROMPT_VERSION`**（当前 `layout-translation.prompt.v1`）并更新 `docs/evidence/v0.8-ui/backend/` 证据（planId 会变、旧译文缓存自然失效）。
- 改 token 估算/计费 → 同步 `plan_breakdown_counts_tokens_and_cache_for_all_pages`、`plan_marks_layout_failures_and_zeroes_their_tokens` 与本文 §7。
- 改 OCR 解析/阈值 → 同步 §3/§6/§7 与 `parse_ocr_page_merges_continuations_and_counts_junk`、`probe_real_samples`（`#[ignore]`，打印真实样本统计）。
- 真实 API 冒烟（**消耗额度**，默认 ignored）：
  - `live_real_document_smoke`：需 env `RR_V08_LIVE_DATA_DIR`（v07 用户数据副本目录）、`RR_V08_LIVE_PAGES`（0-based，逗号分隔）、可选 `RR_V08_LIVE_EVIDENCE`（输出 JSON 路径）与 `RR_V08_LIVE_WORK`；会复制数据到临时目录并在副本写缓存。
  - `live_sentence_translation_smoke`：需 `RR_V08_LIVE_DB` 指向副本 sqlite。
- 本次实测证据：`docs/evidence/v0.8-ui/backend/layout-live-smoke.json`（完整 plan/run JSON）、`layout-live-smoke.md`（摘要）、`coach-sentence-translation-live.txt`。
- 命令入口（`lib.rs`）：`layout_translation_plan_cmd` / `layout_translation_run_cmd` → `db::open_and_migrate` 打开连接后调用 `layout_translation::layout_translation_plan(&conn, &state.data_dir, &request)` / `layout_translation_run(...)`；命令里不做业务校验（全在模块内，便于单测）。`translation_plan_cmd` / `run_translation_cmd` / `get_translation_view_cmd` 未改。

## 12. 已知限制

- 仅支持简体中文目标（`targetLanguage` 空/`zh-Hans`/`zh-CN` → `zh-Hans`），其它值返回错误。
- 版式翻译输出仅包含块坐标与译文；**不重建段落/不替换原文 DOM**，前端按 x/y/w/h 叠层与右侧栏展示；`w/h` 由 OCR 框归一化得到，可能有轻微误差。
- 只看文本层与 OCR 结果，不分析图片内容本身（图片/表格区域永不翻译）。
- OCR `deepseek-ocr` 对超长/复杂页偶发 `finish_reason=length`，结果非确定性（见 §6）；应用会把当次结果（含失败页）写入 OCR 缓存，直到手动清缓存。
- 缓存为文件级、无锁；单窗口使用无并发问题；极端并发写同一缓存文件时最后一次写入生效（tmp+rename 保证不产生半截 JSON）。
- 运行 `layout_translation_run` 是阻塞式长命令（OCR 10–13 s + 每批 chat 5–10 s），Tauri 侧已放阻塞线程；UI 需按“逐页调用 run”展示进度；中途关闭页面不会取消正在进行的 HTTP 请求（无 cancel 参数）。
- 参考文献页识别依赖英文标题白名单 + 行统计；对纯作者-年且无标题的 unusual 列表可能漏判（宁可漏判也不误伤正文/图注；若页面有 heading 但分数不足只标 heading 页）。
