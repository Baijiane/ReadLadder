//! v0.8：基于 OCR 版式识别的逐页翻译计划与执行。
//!
//! 与旧 `translation.rs` 的线性文本翻译并存（旧命令/旧数据完全保留）：
//! - `layout_translation_plan`：OCR（首次，结果持久缓存）→ 解析版式块 → 块过滤 →
//!   逐页计划（可翻译块数、缓存命中、新块数、token 估算、参考文献页、版式失败页）；
//! - `layout_translation_run`：按页翻译可翻译块。译文按
//!   `blockId + text_hash + prompt_version + provider/model + target` 缓存到
//!   `data_dir/layout-translations/`，新块走 DeepSeek chat（每批 ≤8 块，严格
//!   JSON 1:1，最多 3 次修复）。
//!
//! 所有返回结构使用 serde camelCase（`#[serde(rename_all = "camelCase")]`）。
//! 过滤规则与维护说明见 `docs/translation-layout-rules.md`。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::credentials;
use crate::import;
use crate::provider;
use crate::reference;
use crate::translation;

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const OCR_ENDPOINT_DEFAULT: &str = "https://api.deepseek.com/v1/tools/ocr";
const OCR_TIMEOUT_MS: u64 = 240_000;
const CHAT_TIMEOUT_MS: u64 = 120_000;
const OCR_COST_CNY_PER_PAGE: f64 = 0.0015;
const OCR_CACHE_DIR: &str = "ocr";
const LAYOUT_CACHE_DIR: &str = "layout-translations";
const MAX_TRANSLATION_ATTEMPTS: usize = 3;
const MAX_BATCH_BLOCKS: usize = 8;
const MAX_BATCH_CHARS: usize = 6000;
const MAX_PREVIOUS_RESPONSE_CHARS: usize = 1200;

const STATUS_SUCCESS: &str = "success";
const STATUS_PARTIAL: &str = "partial";
const STATUS_INVALID_REQUEST: &str = "invalid_request";
const STATUS_NOT_CONFIGURED: &str = "not_configured";
const STATUS_OCR_ERROR: &str = "ocr_error";
const STATUS_PROVIDER_ERROR: &str = "provider_error";
const STATUS_INVALID_OUTPUT: &str = "invalid_output";

const MSG_NOT_CONFIGURED: &str =
    "尚未配置可用的 AI 服务，请先到设置里填写并保存 AI 密钥后再翻译。";
const MSG_NO_DOCUMENT: &str = "未找到文档，可能已被删除。";
const MSG_TARGET_LANGUAGE: &str = "目前仅支持翻译为简体中文（zh-Hans）。";

/// 译文缓存/计划指纹使用的 prompt 版本；prompt 文本实质变化时递增。
pub const LAYOUT_PROMPT_VERSION: &str = "layout-translation.prompt.v1";

/// 参与翻译的 label 白名单（其余一律保留原文）。OCR 实际输出的图注 label 为
/// `image_caption`（图题）与 `image_footnote`（分图说明/图注正文）。
const TRANSLATABLE_LABELS: &[&str] = &[
    "title",
    "text",
    "caption",
    "image_caption",
    "image_footnote",
];

// ---------------------------------------------------------------------------
// 公共请求 / 响应结构（Tauri 命令返回）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LayoutPlanRequest {
    pub request_id: String,
    pub document_id: String,
    pub target_language: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LayoutPlanPage {
    pub page_index: usize,
    pub page_number: usize,
    pub char_count: i64,
    pub eligible_blocks: i64,
    pub cached_blocks: i64,
    pub new_blocks: i64,
    pub estimated_input_tokens: i64,
    pub estimated_output_tokens: i64,
    pub is_reference: bool,
    pub layout_ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutPlan {
    /// 回显请求 ID，方便前端丢弃过期响应（额外字段，UI 可忽略）。
    pub request_id: String,
    pub plan_id: String,
    pub document_id: String,
    pub target_language: String,
    /// OCR 覆盖的总页数（= pages.length；42 页文档即 42）。
    pub ocr_pages: usize,
    pub ocr_cost_cny: f64,
    pub ocr_cached: bool,
    pub reference_pages: Vec<usize>,
    pub pages: Vec<LayoutPlanPage>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LayoutRunRequest {
    pub request_id: String,
    pub document_id: String,
    pub target_language: String,
    pub pages: Vec<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRunBlock {
    pub block_id: String,
    pub kind: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub source_text: String,
    /// translatable=true 且翻译成功时非空；可翻译但失败或不可翻译时为 null。
    pub translation: Option<String>,
    pub translatable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRunPage {
    pub page_index: usize,
    pub page_number: usize,
    pub layout_ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub blocks: Vec<LayoutRunBlock>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRunStats {
    pub pages: usize,
    pub translated_blocks: usize,
    pub cached_blocks: usize,
    pub skipped_blocks: usize,
    pub ocr_cached: bool,
    pub ocr_cost_cny: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutRunOutcome {
    /// 回显请求 ID（额外字段，UI 可忽略）。
    pub request_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub pages: Vec<LayoutRunPage>,
    pub stats: LayoutRunStats,
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// OCR API 响应（也是 data_dir/ocr/<sha>.json 的缓存格式）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OcrPage {
    #[serde(default)]
    pub index: usize,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub finish_reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OcrResponse {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub object: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<i64>,
    #[serde(default)]
    pub purpose: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_count: Option<usize>,
    #[serde(default)]
    pub pages: Vec<OcrPage>,
    #[serde(default)]
    pub usage: Value,
}

// ---------------------------------------------------------------------------
// 内部中间结构
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct DocInfo {
    id: String,
    sha256: String,
    page_count: i64,
}

#[derive(Debug, Clone)]
struct ChatAccess {
    provider: credentials::ProviderRow,
    secret: String,
}

#[derive(Debug)]
enum ChatAccessError {
    NotConfigured,
    Internal(String),
}

impl ChatAccessError {
    fn message(&self) -> String {
        match self {
            ChatAccessError::NotConfigured => MSG_NOT_CONFIGURED.to_string(),
            ChatAccessError::Internal(msg) => msg.clone(),
        }
    }
    fn status(&self) -> &'static str {
        match self {
            ChatAccessError::NotConfigured => STATUS_NOT_CONFIGURED,
            ChatAccessError::Internal(_) => STATUS_PROVIDER_ERROR,
        }
    }
}

#[derive(Debug, Clone)]
struct OcrFailure {
    message: String,
}

impl OcrFailure {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone)]
struct BatchFailure {
    status: String,
    message: String,
}

#[derive(Debug, Clone)]
struct ParsedBlock {
    order: usize,
    label: String,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    text: String,
}

#[derive(Debug, Clone, Default)]
struct ParsedPage {
    blocks: Vec<ParsedBlock>,
    tagged_lines: usize,
    malformed: usize,
    continuations: usize,
    orphan_lines: usize,
    label_counts: BTreeMap<String, usize>,
}

#[derive(Debug, Clone)]
struct AnalyzedBlock {
    block_id: String,
    label: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    text: String,
    translatable: bool,
    reason: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct AnalyzedPage {
    page_index: usize,
    layout_ok: bool,
    note: Option<String>,
    blocks: Vec<AnalyzedBlock>,
}

#[derive(Debug, Clone, Default)]
struct AnalyzedDocument {
    pages: Vec<AnalyzedPage>,
    reference_pages: Vec<usize>,
    /// (page_index, 中文提示)
    warnings: Vec<(usize, String)>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct TranslationCacheFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    entries: BTreeMap<String, String>,
}

// ---------------------------------------------------------------------------
// 小工具：字符、年份、LaTeX
// ---------------------------------------------------------------------------

fn char_count(text: &str) -> usize {
    text.chars().count()
}

fn truncate_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn contains_cjk(text: &str) -> bool {
    text.chars().any(is_cjk)
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
}

/// 返回去除空白后 CJK 字符所占比例（0..=1）。
fn cjk_ratio(text: &str) -> f64 {
    let mut total = 0usize;
    let mut cjk = 0usize;
    for c in text.chars() {
        if c.is_whitespace() {
            continue;
        }
        total += 1;
        if is_cjk(c) {
            cjk += 1;
        }
    }
    if total == 0 {
        0.0
    } else {
        cjk as f64 / total as f64
    }
}

fn count_four_digit_years(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut count = 0usize;
    let mut i = 0usize;
    while i + 4 <= bytes.len() {
        if bytes[i..i + 4].iter().all(|b| b.is_ascii_digit()) {
            let prev_digit = i > 0 && bytes[i - 1].is_ascii_digit();
            let next_digit = i + 4 < bytes.len() && bytes[i + 4].is_ascii_digit();
            if !prev_digit && !next_digit {
                if let Ok(year) = text[i..i + 4].parse::<u32>() {
                    if (1900..=2099).contains(&year) {
                        count += 1;
                    }
                }
                i += 4;
                continue;
            }
        }
        i += 1;
    }
    count
}

fn count_latex_superscripts(text: &str) -> usize {
    let mut count = 0usize;
    let mut rest = text;
    while let Some(pos) = rest.find("\\(") {
        rest = &rest[pos + 2..];
        if rest.trim_start().starts_with('^') {
            count += 1;
        }
    }
    count
}

fn starts_with_latex_superscript(text: &str) -> bool {
    let t = text.trim_start();
    if let Some(rest) = t.strip_prefix("\\(") {
        rest.trim_start().starts_with('^')
    } else {
        false
    }
}

/// 去掉 `\( ... \)`、`\[ ... \]`、`$$ ... $$` 数学片段后的文本。
fn strip_latex_math(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < text.len() {
        let rest = &text[i..];
        if rest.starts_with("\\(") {
            if let Some(rel) = rest[2..].find("\\)") {
                i += 2 + rel + 2;
                continue;
            } else {
                break;
            }
        }
        if rest.starts_with("\\[") {
            if let Some(rel) = rest[2..].find("\\]") {
                i += 2 + rel + 2;
                continue;
            } else {
                break;
            }
        }
        if rest.starts_with("$$") {
            if let Some(rel) = rest[2..].find("$$") {
                i += 2 + rel + 2;
                continue;
            } else {
                break;
            }
        }
        if let Some(c) = rest.chars().next() {
            out.push(c);
            i += c.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn normalize_repeat_key(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

// ---------------------------------------------------------------------------
// OCR markdown 解析
// ---------------------------------------------------------------------------

fn parse_tagged_line(line: &str) -> Option<(String, f64, f64, f64, f64, String)> {
    let rest = line.strip_prefix("<｜ref｜>")?;
    let (label, rest) = rest.split_once("<｜/ref｜>")?;
    let label = label.trim();
    if label.is_empty() || char_count(label) > 40 {
        return None;
    }
    let rest = rest.trim_start();
    let rest = rest.strip_prefix("<｜box｜>").unwrap_or(rest);
    let (coords, text_part) = if let Some(after) = rest.strip_prefix("[[") {
        let close = after.find("]]")?;
        (&after[..close], &after[close + 2..])
    } else {
        return None;
    };
    let mut nums: Vec<f64> = Vec::with_capacity(4);
    for part in coords.split(',') {
        let value = part.trim().parse::<f64>().ok()?;
        if !value.is_finite() {
            return None;
        }
        nums.push(value);
    }
    if nums.len() != 4 {
        return None;
    }
    let text_part = text_part.trim_start();
    let text_part = text_part.strip_prefix("<｜/box｜>").unwrap_or(text_part);
    Some((
        label.to_string(),
        nums[0],
        nums[1],
        nums[2],
        nums[3],
        text_part.trim().to_string(),
    ))
}

fn parse_ocr_page(text: &str) -> ParsedPage {
    let mut out = ParsedPage::default();
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let normalized = normalized.trim_start_matches('\u{feff}');
    for raw_line in normalized.split('\n') {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("<｜ref｜>") {
            match parse_tagged_line(line) {
                Some((label, x1, y1, x2, y2, block_text)) => {
                    let label_key = label.to_ascii_lowercase();
                    *out.label_counts.entry(label_key.clone()).or_insert(0) += 1;
                    out.tagged_lines += 1;
                    let order = out.blocks.len();
                    out.blocks.push(ParsedBlock {
                        order,
                        label: label_key,
                        x1,
                        y1,
                        x2,
                        y2,
                        text: block_text,
                    });
                }
                None => {
                    out.malformed += 1;
                }
            }
        } else if let Some(last) = out.blocks.last_mut() {
            // 无版式标签的续行：并入上一块（OCR 常把图注/正文换行拆成独立行）。
            out.continuations += 1;
            if last.text.is_empty() {
                last.text.push_str(line);
            } else {
                last.text.push('\n');
                last.text.push_str(line);
            }
        } else {
            out.orphan_lines += 1;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 参考文献页识别（复用 translation.rs 的规则，输入为 OCR 解析出的块文本）
// ---------------------------------------------------------------------------

fn detect_reference_pages_ocr(page_texts: &[String]) -> Vec<usize> {
    let n = page_texts.len();
    let feats: Vec<translation::RefPageFeat> = page_texts
        .iter()
        .map(|t| translation::page_reference_features(t))
        .collect();
    let heading: Vec<bool> = page_texts
        .iter()
        .map(|t| {
            t.lines()
                .any(|line| translation::is_reference_heading(line))
                || translation::is_reference_heading(t.trim())
        })
        .collect();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < n {
        if heading[i] {
            out.push(i);
            let mut j = i + 1;
            while j < n
                && !heading[j]
                && translation::page_is_reference_continuation(&feats[j])
            {
                out.push(j);
                j += 1;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 块过滤规则（与 docs/translation-layout-rules.md 保持一致）
// ---------------------------------------------------------------------------

fn starts_numbered_entry(text: &str) -> bool {
    let t = text.trim_start();
    if let Some(rest) = t.strip_prefix('[') {
        let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
        if (1..=3).contains(&digits) {
            if let Some(after) = rest[digits..].strip_prefix(']') {
                return after.trim_start().chars().next().is_some();
            }
        }
        return false;
    }
    let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
    if (1..=3).contains(&digits) {
        let after = &t[digits..];
        let mut it = after.chars();
        if let Some(p) = it.next() {
            if (p == '.' || p == ')') && it.next().map(|c| c.is_whitespace()).unwrap_or(false) {
                return true;
            }
        }
    }
    false
}

fn looks_like_page_number(text: &str) -> bool {
    let s = text.trim();
    if s.is_empty() || char_count(s) > 20 {
        return false;
    }
    let lower = s.to_lowercase();
    let stripped = lower
        .strip_prefix("page ")
        .or_else(|| lower.strip_prefix("p. "))
        .or_else(|| lower.strip_prefix("p "))
        .unwrap_or(lower.as_str());
    let stripped = stripped
        .trim()
        .trim_matches(|c: char| c == '-' || c == '–' || c == '—' || c == '|' || c == '·')
        .trim();
    !stripped.is_empty() && stripped.chars().all(|c| c.is_ascii_digit())
}

fn looks_like_journal_citation(text: &str) -> bool {
    let t = text.trim();
    let first = match t.split_whitespace().next() {
        Some(v) => v,
        None => return false,
    };
    if !first.ends_with('.') || first.len() < 3 || first.len() > 28 {
        return false;
    }
    if !first.chars().next().map(|c| c.is_alphabetic()).unwrap_or(false) {
        return false;
    }
    let rest: String = t.chars().skip(first.chars().count()).take(100).collect();
    count_four_digit_years(&rest) >= 1
}

fn looks_like_publication_metadata(text: &str) -> bool {
    let lower = text.to_lowercase();
    let trimmed = lower.trim();
    // 期刊首页常见的碎片化元数据标签（通常独立成块）。
    const FRONT_MATTER: &[&str] = &[
        "check for updates",
        "edited by",
        "reviewed by",
        "specialty section",
        "citation",
    ];
    if FRONT_MATTER.iter().any(|n| trimmed == *n) {
        return true;
    }
    if char_count(text) <= 40 {
        let starts = ["received ", "accepted ", "published ", "revised "];
        if starts.iter().any(|p| trimmed.starts_with(p)) && trimmed.chars().any(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    if ["open-access", "open access", "creative commons", "distributed under the terms", "©"]
        .iter()
        .any(|n| lower.contains(n))
    {
        return true;
    }
    // “通信作者”只在作为块首标签时视为元数据；正文句子里的 corresponding authors 不触发。
    let lead = trimmed.trim_start_matches(|c: char| c == '*' || c == ' ' || c == '#' || c == '†');
    if lead.starts_with("correspondence") || lead.starts_with("corresponding author") {
        return true;
    }
    const NEEDLES: &[&str] = &[
        "doi:",
        "doi.org/",
        "http://",
        "https://",
        "www.",
        "@",
        "author manuscript",
        "hhs public access",
        "published in final edited form",
        "available in pmc",
        "pmc",
        "pmid",
        "copyright",
        "all rights reserved",
        "creative commons",
        "open access",
        "license",
        "present address",
        "current address",
        "electronic address",
        "biorxiv",
        "medrxiv",
        "preprint",
    ];
    if NEEDLES.iter().any(|n| lower.contains(n)) {
        return true;
    }
    looks_like_journal_citation(text)
}

fn looks_like_affiliation(text: &str) -> bool {
    let lower = text.to_lowercase();
    const KEYWORDS: &[&str] = &[
        "university",
        "institute",
        "department",
        "laboratory",
        "hospital",
        "center",
        "centre",
        "college",
        "school of",
        "faculty",
        "academy",
        "national institutes of health",
        "bethesda",
        "usa",
        "united states",
        "china",
        "germany",
        "united kingdom",
        "france",
        "japan",
        "korea",
        "canada",
        "australia",
        "netherlands",
        "switzerland",
    ];
    let hits = KEYWORDS.iter().filter(|k| lower.contains(**k)).count();
    if starts_with_latex_superscript(text) && (hits >= 1 || text.contains(';')) {
        return true;
    }
    // 非上标开头的单位行：只接受“短且像机构列表”的块（如 "Sun Yat-sen University, China"）；
    // 长正文段落里常顺带提到 USA/China 或实验室名称，不能仅凭关键词命中判为单位。
    if looks_like_prose_sentence(text) || char_count(text) > 200 {
        return false;
    }
    hits >= 2
}

/// 英文散文句特征：出现多个常见虚词/系动词时，说明是正文句子而不是作者名单。
/// 作者名单主要是“姓名 + 上标单位编号 + 逗号”，几乎不含这些词。
fn looks_like_prose_sentence(text: &str) -> bool {
    let lower = text.to_lowercase();
    const PROSE: &[&str] = &[
        " the ", " of ", " that ", " with ", " are ", " is ", " was ", " were ", " in ", " to ",
        " by ", " from ", " this ", " these ", " we ", " our ", " they ", " their ", " which ",
        " as ", " for ", " on ", " at ", " be ", " have ", " has ", " not ", " can ", " may ",
    ];
    PROSE.iter().filter(|w| lower.contains(**w)).count() >= 2
}

fn looks_like_author_block(text: &str) -> bool {
    // 长正文段落里常出现 CD4 \( ^{+} \) 之类的行内上标，不能仅凭上标+逗号判为作者。
    if looks_like_prose_sentence(text) {
        return false;
    }
    let lower = text.to_lowercase();
    let supers = count_latex_superscripts(text);
    let commas = text.matches(',').count();
    let chars = char_count(text);
    if supers >= 2 && (commas >= 2 || lower.contains(" and ")) && chars <= 600 {
        return true;
    }
    if lower.contains("et al.") && chars <= 160 {
        return true;
    }
    if supers >= 1 && commas >= 1 && chars <= 160 && !text.trim_end().ends_with('.') {
        return true;
    }
    false
}

fn looks_like_reference_entry(text: &str) -> bool {
    let s = text.trim();
    if !starts_numbered_entry(s) {
        return false;
    }
    let lower = s.to_lowercase();
    lower.contains("pubmed")
        || lower.contains("doi")
        || count_four_digit_years(s) >= 1
}

fn looks_like_math_only(text: &str) -> bool {
    let has_math = text.contains("\\(") || text.contains("\\[") || text.contains("$$");
    if !has_math {
        return false;
    }
    let stripped = strip_latex_math(text);
    stripped.chars().filter(|c| c.is_alphabetic()).count() < 8
}

/// 判断一个块是否可翻译。返回 (translatable, 中文 skip 原因)。
fn classify_block(label: &str, text: &str, repeated_on_pages: bool) -> (bool, Option<String>) {
    let k = label.trim().to_ascii_lowercase();
    let t = text.trim();
    let skip = |reason: &str| (false, Some(reason.to_string()));
    if t.is_empty() {
        return skip("空文本，不翻译");
    }
    if !TRANSLATABLE_LABELS.contains(&k.as_str()) {
        let reason = match k.as_str() {
            "header" | "footer" | "page_number" | "aside_text" | "page_footnote" => {
                "页眉、页脚或页边固定文字，不翻译"
            }
            "ref_text" => "参考文献内容，不翻译",
            "image" | "image_block" | "table" | "chart" | "figure" => {
                "图片、表格或图表内容，不翻译"
            }
            "list" => "列表/编号容器，不翻译",
            _ => "非正文版式块，不翻译",
        };
        return skip(reason);
    }
    if repeated_on_pages {
        return skip("跨页重复出现的固定文字，不翻译");
    }
    if looks_like_page_number(t) {
        return skip("页码，不翻译");
    }
    // 编号文献条目优先于元数据判断：条目常带 PMID/DOI/年份，应归为“参考文献条目”。
    if looks_like_reference_entry(t) {
        return skip("疑似参考文献条目，不翻译");
    }
    // 长段正文（数据可用性声明、致谢等）偶尔含 "corresponding authors" 之类的词，
    // 不因此整段跳过；元数据判定只作用于短块。
    if char_count(t) <= 400 && looks_like_publication_metadata(t) {
        return skip("期刊、出版信息或 DOI/URL 等引用信息，不翻译");
    }
    if looks_like_affiliation(t) {
        return skip("作者单位/机构信息，不翻译");
    }
    if looks_like_author_block(t) {
        return skip("作者姓名，不翻译");
    }
    if looks_like_math_only(t) {
        return skip("以公式为主，不翻译");
    }
    if t.chars().filter(|c| c.is_alphabetic()).count() < 3 {
        return skip("纯符号、数字或过短内容，不翻译");
    }
    (true, None)
}

// ---------------------------------------------------------------------------
// OCR 结果 → 逐页分析（版式可用性 + 块分类 + 参考文献页）
// ---------------------------------------------------------------------------

fn make_block_id(page_index: usize, order: usize, label: &str, text: &str) -> String {
    let hash = reference::sha256_hex(format!("{label}\n{text}").as_bytes());
    format!("lay-{:02}-{:03}-{}", page_index, order, &hash[..10])
}

fn analyze_ocr(ocr: &OcrResponse, total_pages: usize) -> AnalyzedDocument {
    let mut parsed: Vec<Option<ParsedPage>> = (0..total_pages).map(|_| None).collect();
    let mut finish: Vec<String> = vec![String::new(); total_pages];
    for (pos, page) in ocr.pages.iter().enumerate() {
        let idx = if page.index < total_pages {
            page.index
        } else if pos < total_pages {
            pos
        } else {
            continue;
        };
        if parsed[idx].is_none() {
            parsed[idx] = Some(parse_ocr_page(&page.text));
            finish[idx] = page.finish_reason.trim().to_ascii_lowercase();
        }
    }

    let mut page_texts: Vec<String> = Vec::with_capacity(total_pages);
    for idx in 0..total_pages {
        let text = match &parsed[idx] {
            Some(p) => p
                .blocks
                .iter()
                .filter(|b| !b.text.trim().is_empty())
                .map(|b| b.text.as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            None => String::new(),
        };
        page_texts.push(text);
    }
    let reference_pages = detect_reference_pages_ocr(&page_texts);

    // 跨页重复文字（规范化后出现在 ≥3 页且长度 ≥5，用于过滤 running text）。
    let mut repeats: HashMap<String, HashSet<usize>> = HashMap::new();
    for (idx, page) in parsed.iter().enumerate() {
        if let Some(pp) = page {
            for b in &pp.blocks {
                if b.text.trim().is_empty() {
                    continue;
                }
                let key = normalize_repeat_key(&b.text);
                if char_count(&key) >= 5 {
                    repeats.entry(key).or_default().insert(idx);
                }
            }
        }
    }

    let mut pages: Vec<AnalyzedPage> = Vec::with_capacity(total_pages);
    let mut warnings: Vec<(usize, String)> = Vec::new();

    for idx in 0..total_pages {
        let pp = match parsed[idx].take() {
            Some(p) => p,
            None => {
                pages.push(AnalyzedPage {
                    page_index: idx,
                    layout_ok: false,
                    note: Some("OCR 未返回该页内容，将跳过翻译。".to_string()),
                    blocks: Vec::new(),
                });
                warnings.push((idx, format!("第 {} 页未返回 OCR 识别结果。", idx + 1)));
                continue;
            }
        };
        if pp.malformed > 0 {
            warnings.push((
                idx,
                format!("第 {} 页有 {} 行版式标记无法解析，已忽略。", idx + 1, pp.malformed),
            ));
        }
        if pp.continuations > 0 {
            warnings.push((
                idx,
                format!(
                    "第 {} 页有 {} 处无标签续行，已并入上一块。",
                    idx + 1,
                    pp.continuations
                ),
            ));
        }
        if pp.orphan_lines > 0 {
            warnings.push((
                idx,
                format!("第 {} 页有 {} 行无归属文本，已忽略。", idx + 1, pp.orphan_lines),
            ));
        }

        // ---- 版式可用性判定（layoutOk=false 的页不翻译，保留原文） ----
        let image_count = pp.label_counts.get("image").copied().unwrap_or(0);
        let mut dup_seen: HashMap<String, usize> = HashMap::new();
        let mut max_dup = 0usize;
        for b in &pp.blocks {
            let key = normalize_repeat_key(&b.text);
            if char_count(&key) >= 10 {
                let count = dup_seen.entry(key).or_insert(0);
                *count += 1;
                if *count > max_dup {
                    max_dup = *count;
                }
            }
        }
        let has_text = pp.blocks.iter().any(|b| !b.text.trim().is_empty());

        let mut note: Option<String> = None;
        if finish[idx] == "length" {
            note = Some("版式识别失败（识别被截断），将跳过翻译。".to_string());
        } else if image_count > 300 || (pp.tagged_lines > 300 && image_count * 3 > pp.tagged_lines * 2)
        {
            note = Some("版式识别失败（图片区域过多），将跳过翻译。".to_string());
        } else if max_dup >= 20 {
            note = Some("版式识别失败（图注重复异常），将跳过翻译。".to_string());
        } else if pp.malformed >= 30 && pp.malformed * 2 >= pp.tagged_lines {
            note = Some("版式识别失败（版式标记解析失败过多），将跳过翻译。".to_string());
        } else if !has_text {
            note = Some("未识别到可用内容（可能为空白页或纯图片页），将跳过翻译。".to_string());
        }
        if let Some(n) = note {
            pages.push(AnalyzedPage {
                page_index: idx,
                layout_ok: false,
                note: Some(n),
                blocks: Vec::new(),
            });
            continue;
        }

        // ---- 块分类 ----
        let mut blocks: Vec<AnalyzedBlock> = Vec::new();
        for b in &pp.blocks {
            let raw_text = b.text.trim();
            if raw_text.is_empty() {
                continue;
            }
            let label = b.label.trim().to_ascii_lowercase();
            let rk = normalize_repeat_key(raw_text);
            let repeated = char_count(&rk) >= 5
                && repeats.get(&rk).map(|s| s.len() >= 3).unwrap_or(false);
            let (translatable, reason) = classify_block(&label, raw_text, repeated);
            let x = (b.x1 / 1000.0).clamp(0.0, 1.0);
            let y = (b.y1 / 1000.0).clamp(0.0, 1.0);
            let w = ((b.x2 - b.x1) / 1000.0).clamp(0.0, 1.0);
            let h = ((b.y2 - b.y1) / 1000.0).clamp(0.0, 1.0);
            blocks.push(AnalyzedBlock {
                block_id: make_block_id(idx, b.order, &label, raw_text),
                label,
                x,
                y,
                w,
                h,
                text: raw_text.to_string(),
                translatable,
                reason,
            });
        }
        pages.push(AnalyzedPage {
            page_index: idx,
            layout_ok: true,
            note: None,
            blocks,
        });
    }

    AnalyzedDocument {
        pages,
        reference_pages,
        warnings,
    }
}

// ---------------------------------------------------------------------------
// 缓存（OCR 原始结果 + 译文）
// ---------------------------------------------------------------------------

fn ocr_cache_key(doc: &DocInfo) -> String {
    let sha = doc.sha256.trim();
    if !sha.is_empty() {
        sha.to_ascii_lowercase()
    } else {
        format!(
            "doc-{}",
            &reference::sha256_hex(doc.id.as_bytes())[..16]
        )
    }
}

fn ocr_cache_path(data_dir: &Path, key: &str) -> PathBuf {
    data_dir.join(OCR_CACHE_DIR).join(format!("{key}.json"))
}

fn read_ocr_cache(data_dir: &Path, key: &str) -> Option<OcrResponse> {
    let path = ocr_cache_path(data_dir, key);
    let text = fs::read_to_string(&path).ok()?;
    let resp: OcrResponse = serde_json::from_str(&text).ok()?;
    if resp.pages.is_empty() {
        return None;
    }
    Some(resp)
}

fn write_ocr_cache(data_dir: &Path, key: &str, ocr: &OcrResponse) {
    let dir = data_dir.join(OCR_CACHE_DIR);
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(body) = serde_json::to_string(ocr) else {
        return;
    };
    let path = ocr_cache_path(data_dir, key);
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, body).is_ok() {
        let _ = fs::rename(&tmp, &path);
    }
}

fn translation_cache_key(
    block_id: &str,
    text: &str,
    prompt_version: &str,
    provider_id: &str,
    model: &str,
    target_language: &str,
) -> String {
    let text_hash = reference::sha256_hex(text.as_bytes());
    let raw = format!(
        "{block_id}|{text_hash}|{prompt_version}|{provider_id}|{model}|{target_language}"
    );
    reference::sha256_hex(raw.as_bytes())
}

fn translation_cache_path(
    data_dir: &Path,
    document_id: &str,
    target_language: &str,
    provider_id: &str,
    model: &str,
) -> PathBuf {
    let seed = format!("{document_id}|{target_language}|{provider_id}|{model}");
    let hash = reference::sha256_hex(seed.as_bytes());
    data_dir
        .join(LAYOUT_CACHE_DIR)
        .join(format!("{}.json", &hash[..32]))
}

fn load_translation_cache(path: &Path) -> TranslationCacheFile {
    let mut cache = fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<TranslationCacheFile>(&text).ok())
        .unwrap_or_default();
    cache.version = 1;
    cache
}

fn save_translation_cache(path: &Path, cache: &TranslationCacheFile) {
    let Some(dir) = path.parent() else {
        return;
    };
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let Ok(body) = serde_json::to_string(cache) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, body).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

// ---------------------------------------------------------------------------
// 计划构建（纯函数，便于单测）
// ---------------------------------------------------------------------------

fn ocr_cost_cny(total_pages: usize) -> f64 {
    ((total_pages as f64) * OCR_COST_CNY_PER_PAGE * 10_000.0).round() / 10_000.0
}

fn compute_plan_id(
    document_id: &str,
    target_language: &str,
    provider_id: &str,
    model: &str,
    total_pages: usize,
    analyzed: &AnalyzedDocument,
) -> String {
    let mut fingerprint = String::new();
    for ap in &analyzed.pages {
        fingerprint.push_str(&format!(
            "{}|{}|{}|",
            ap.page_index,
            ap.layout_ok as u8,
            ap.blocks.len()
        ));
        for b in &ap.blocks {
            fingerprint.push_str(&format!(
                "{}:{:?}:{}:{:.4},{:.4},{:.4},{:.4};",
                b.block_id,
                b.translatable,
                reference::sha256_hex(b.text.as_bytes()),
                b.x,
                b.y,
                b.w,
                b.h
            ));
        }
        fingerprint.push('\n');
    }
    let seed = format!(
        "{document_id}|{target_language}|{provider_id}|{model}|{LAYOUT_PROMPT_VERSION}|{total_pages}|{fingerprint}"
    );
    format!("layout-{}", &reference::sha256_hex(seed.as_bytes())[..24])
}

#[allow(clippy::too_many_arguments)]
fn build_plan_from_ocr(
    request_id: &str,
    document_id: &str,
    target_language: &str,
    total_pages: usize,
    analyzed: &AnalyzedDocument,
    provider_id: &str,
    model: &str,
    ocr_cached: bool,
    cache: &TranslationCacheFile,
) -> LayoutPlan {
    let mut pages: Vec<LayoutPlanPage> = Vec::with_capacity(analyzed.pages.len());
    for ap in &analyzed.pages {
        let mut eligible = 0i64;
        let mut cached_blocks = 0i64;
        let mut chars = 0i64;
        let mut new_chars = 0i64;
        if ap.layout_ok {
            for b in &ap.blocks {
                if !b.translatable {
                    continue;
                }
                eligible += 1;
                let c = char_count(&b.text) as i64;
                chars += c;
                let key = translation_cache_key(
                    &b.block_id,
                    &b.text,
                    LAYOUT_PROMPT_VERSION,
                    provider_id,
                    model,
                    target_language,
                );
                if cache.entries.contains_key(&key) {
                    cached_blocks += 1;
                } else {
                    new_chars += c;
                }
            }
        }
        let new_blocks = eligible - cached_blocks;
        let (estimated_input_tokens, estimated_output_tokens) = if new_blocks > 0 {
            ((new_chars + 3) / 4, (new_chars * 3 / 2 + 3) / 4)
        } else {
            (0, 0)
        };
        pages.push(LayoutPlanPage {
            page_index: ap.page_index,
            page_number: ap.page_index + 1,
            char_count: chars,
            eligible_blocks: eligible,
            cached_blocks,
            new_blocks,
            estimated_input_tokens,
            estimated_output_tokens,
            is_reference: analyzed.reference_pages.contains(&ap.page_index),
            layout_ok: ap.layout_ok,
            note: ap.note.clone(),
        });
    }

    let plan_id = compute_plan_id(
        document_id,
        target_language,
        provider_id,
        model,
        total_pages,
        analyzed,
    );
    let warnings = analyzed.warnings.iter().map(|(_, w)| w.clone()).collect();

    LayoutPlan {
        request_id: request_id.to_string(),
        plan_id,
        document_id: document_id.to_string(),
        target_language: target_language.to_string(),
        ocr_pages: total_pages,
        ocr_cost_cny: ocr_cost_cny(total_pages),
        ocr_cached,
        reference_pages: analyzed.reference_pages.clone(),
        pages,
        warnings,
    }
}

fn resolve_total_pages(ocr: &OcrResponse, doc_page_count: i64) -> usize {
    let doc_pc = doc_page_count.max(0) as usize;
    let declared = ocr.page_count.unwrap_or(0);
    let max_index = ocr
        .pages
        .iter()
        .map(|p| p.index.saturating_add(1))
        .max()
        .unwrap_or(0);
    declared.max(ocr.pages.len()).max(max_index).max(doc_pc)
}

// ---------------------------------------------------------------------------
// OCR HTTP 请求
// ---------------------------------------------------------------------------

fn ocr_endpoint() -> String {
    std::env::var("RR_OCR_ENDPOINT")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| OCR_ENDPOINT_DEFAULT.to_string())
}

fn http_failure_message(status: u16) -> String {
    match status {
        401 | 403 => "AI 服务鉴权失败，请检查设置中的密钥是否正确。".to_string(),
        429 => "版式识别请求过于频繁（限流），请稍后再试。".to_string(),
        400 | 422 => "版式识别请求被拒绝（可能文档过大或格式不受支持），请稍后重试。".to_string(),
        _ => format!("版式识别服务暂时不可用（HTTP {status}），请稍后再试。"),
    }
}

fn ocr_http(secret: &str, pdf: &[u8]) -> Result<OcrResponse, OcrFailure> {
    let boundary = format!(
        "----ReadLadderOcr{}",
        &reference::sha256_hex(format!("{}:{}", pdf.len(), secret.len()).as_bytes())[..24]
    );
    let mut body: Vec<u8> = Vec::with_capacity(pdf.len() + 1024);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"purpose\"\r\n\r\nrich_layout_recognition\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"document.pdf\"\r\nContent-Type: application/pdf\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(pdf);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_millis(OCR_TIMEOUT_MS))
        .connect_timeout(Duration::from_secs(30))
        .user_agent("ReadLadder/0.8")
        .build()
        .map_err(|_| OcrFailure::new("无法初始化版式识别客户端，请重试。"))?;

    let response = client
        .post(ocr_endpoint())
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {secret}"),
        )
        .body(body)
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                OcrFailure::new("版式识别请求超时（可能是文档较大或服务繁忙），请稍后重试。")
            } else {
                OcrFailure::new("版式识别网络请求失败，请检查网络后重试。")
            }
        })?;

    let status = response.status();
    let text = response.text().unwrap_or_default();
    if !status.is_success() {
        return Err(OcrFailure::new(http_failure_message(status.as_u16())));
    }
    let parsed: OcrResponse = serde_json::from_str(&text).map_err(|_| {
        OcrFailure::new("版式识别服务返回了无法解析的内容，请稍后重试。")
    })?;
    if parsed.pages.is_empty() {
        return Err(OcrFailure::new(
            "版式识别没有返回任何页面内容，请稍后重试。",
        ));
    }
    Ok(parsed)
}

/// 在独立线程里执行阻塞 HTTP，避免在 Tauri 异步运行时上下文里 panic。
fn run_ocr_request(secret: &str, pdf: &[u8]) -> Result<OcrResponse, OcrFailure> {
    let secret = secret.to_string();
    let pdf = pdf.to_vec();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(ocr_http(&secret, &pdf));
    });
    rx.recv()
        .map_err(|_| OcrFailure::new("版式识别请求意外中断，请重试。"))?
}

// ---------------------------------------------------------------------------
// 数据库 / 配置访问
// ---------------------------------------------------------------------------

fn load_doc_info(conn: &Connection, document_id: &str) -> Result<DocInfo, String> {
    conn.query_row(
        "SELECT id, sha256, page_count FROM documents WHERE id = ?1",
        params![document_id],
        |r| {
            Ok(DocInfo {
                id: r.get(0)?,
                sha256: r.get(1)?,
                page_count: r.get(2)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| MSG_NO_DOCUMENT.to_string())
}

fn load_chat_access(conn: &Connection) -> Result<ChatAccess, ChatAccessError> {
    let provider_row = match credentials::get_provider(conn, "chat") {
        Ok(Some(p)) => p,
        Ok(None) => return Err(ChatAccessError::NotConfigured),
        Err(e) => return Err(ChatAccessError::Internal(format!("读取 AI 配置失败：{e}"))),
    };
    let key_ref = match provider_row.key_ref.as_deref() {
        Some(k) if !k.trim().is_empty() => k,
        _ => return Err(ChatAccessError::NotConfigured),
    };
    let secret = match provider::read_provider_secret(key_ref) {
        Ok(Some(s)) if !s.trim().is_empty() => s,
        Ok(_) => return Err(ChatAccessError::NotConfigured),
        Err(e) => return Err(ChatAccessError::Internal(format!("读取 AI 密钥失败：{e}"))),
    };
    Ok(ChatAccess {
        provider: provider_row,
        secret,
    })
}

fn normalize_target_language(raw: &str) -> Result<String, String> {
    let t = raw.trim();
    if t.is_empty() || t.eq_ignore_ascii_case("zh-hans") || t.eq_ignore_ascii_case("zh-cn") {
        Ok("zh-Hans".to_string())
    } else {
        Err(MSG_TARGET_LANGUAGE.to_string())
    }
}

/// 计划/运行共用：读取 OCR 缓存；未命中时调用 OCR 并写缓存。
fn ensure_ocr(
    conn: &Connection,
    data_dir: &Path,
    doc: &DocInfo,
    access: &ChatAccess,
) -> Result<(OcrResponse, bool), OcrFailure> {
    let key = ocr_cache_key(doc);
    if let Some(cached) = read_ocr_cache(data_dir, &key) {
        return Ok((cached, true));
    }
    let pdf = import::read_document_pdf(conn, data_dir, &doc.id)
        .map_err(|e| OcrFailure::new(format!("读取原文 PDF 失败：{}", e.message)))?;
    let ocr = run_ocr_request(&access.secret, &pdf)?;
    write_ocr_cache(data_dir, &key, &ocr);
    Ok((ocr, false))
}

// ---------------------------------------------------------------------------
// 翻译 prompt / 解析 / 校验
// ---------------------------------------------------------------------------

fn batch_input_json(blocks: &[&AnalyzedBlock]) -> String {
    let items: Vec<Value> = blocks
        .iter()
        .map(|b| json!({"blockId": b.block_id, "kind": b.label, "text": b.text}))
        .collect();
    serde_json::to_string(&items).unwrap_or_else(|_| "[]".to_string())
}

fn build_batch_prompt(blocks: &[&AnalyzedBlock]) -> String {
    let mut p = String::new();
    p.push_str("你是学术论文全文翻译助手，负责把英文论文的版式块逐块忠实翻译成简体中文。\n\n");
    p.push_str("【任务】\n把下面 JSON 数组中的每个块翻译成简体中文。数组元素格式：{\"blockId\":\"...\",\"kind\":\"...\",\"text\":\"...\"}。\n\n");
    p.push_str("【硬性要求】\n");
    p.push_str("1. 只输出一个严格 JSON 对象，格式为：{\"translations\":[{\"blockId\":\"...\",\"text\":\"...\"}]}。不要输出 Markdown 代码块、解释、注释或任何多余文字。\n");
    p.push_str("2. translations 必须与输入块一一对应、顺序一致：每个 blockId 恰好出现一次，不能遗漏、不能增加、不能重复、不能改写。\n");
    p.push_str("3. text 必须是该块的完整、忠实、通顺的简体中文译文；不得省略、概括、改写、合并或拆分，不要输出半成品。\n");
    p.push_str("4. 原样保留：引用编号与括号数字（如 (1)、[12]）、LaTeX 数学与上下标（如 \\( ^{1} \\)、\\( \\mathrm{CD4^{+}} \\)）、基因/蛋白名、缩写、单位、数字、专有名词；不要翻译或改写这些内容。\n");
    p.push_str("5. 学术语体：准确、克制、书面化；不要添加原文没有的内容或译注，不要写写作分析，不要总结全文。\n");
    p.push_str("6. 只翻译本次提供的块；若输入中出现参考文献、作者、单位或页眉页脚等非正文内容，请保守处理（照常给出该块的简短中文或保留原文），不要补充文献信息。\n");
    p.push_str("7. 保留块内换行（用 \\n 表示）；不要改变块的数量与顺序。\n\n");
    p.push_str("【待翻译块】\n");
    p.push_str(&batch_input_json(blocks));
    p.push_str("\n\n【输出】\n只输出符合上述格式的 JSON 对象，不要输出其它内容。");
    p
}

fn build_retry_prompt(base_prompt: &str, errors: &[String], previous_response: &str) -> String {
    let mut p = String::new();
    p.push_str(base_prompt);
    p.push_str("\n\n【上次输出未被接受】\n你上一次的输出存在以下问题：\n");
    for (i, err) in errors.iter().take(12).enumerate() {
        p.push_str(&format!("{}. {}\n", i + 1, err));
    }
    p.push_str("请重新输出完整、严格的 JSON 对象（只包含 translations 数组，覆盖全部输入块，顺序一致）。\n");
    p.push_str("上一次输出（节选，仅供对照）：\n<previous_response>\n");
    p.push_str(&truncate_chars(previous_response, MAX_PREVIOUS_RESPONSE_CHARS));
    p.push_str("\n</previous_response>");
    p
}

fn strip_code_fence(content: &str) -> String {
    let mut t = content.trim();
    if let Some(rest) = t.strip_prefix("```") {
        if let Some(pos) = rest.find('\n') {
            t = &rest[pos + 1..];
        } else {
            t = rest;
        }
        if let Some(stripped) = t.trim_end().strip_suffix("```") {
            t = stripped;
        }
    }
    t.trim().to_string()
}

/// 从模型输出中稳健提取 JSON 值（允许代码围栏与前后解释文字）。
fn extract_json_value(content: &str) -> Option<Value> {
    let trimmed = content.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    let unfenced = strip_code_fence(trimmed);
    if let Ok(v) = serde_json::from_str::<Value>(&unfenced) {
        return Some(v);
    }
    let start = unfenced.find('{')?;
    let end = unfenced.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str::<Value>(&unfenced[start..=end]).ok()
}

/// 校验单块译文：非空、中文、不是原文照抄、长度合理。返回清理后的译文。
fn validate_translation_text(raw: &str, source: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("的 text 为空。".to_string());
    }
    let source_trimmed = source.trim();
    let source_is_chinese = cjk_ratio(source_trimmed) >= 0.2;
    if !source_is_chinese {
        if text == source_trimmed {
            return Err("的译文与原文相同，疑似未翻译。".to_string());
        }
        if !contains_cjk(text) {
            return Err("的译文不含中文。".to_string());
        }
    }
    let src_len = char_count(source_trimmed);
    let tgt_len = char_count(text);
    let allowed = src_len.saturating_mul(4).saturating_add(160);
    if tgt_len > allowed {
        return Err("的译文长度异常（疑似混入非译文内容）。".to_string());
    }
    Ok(text.to_string())
}

/// 校验并解析一批块的翻译结果（严格 1:1）。成功返回与 `blocks` 同序的译文。
fn parse_batch_response(
    content: &str,
    blocks: &[&AnalyzedBlock],
) -> Result<Vec<String>, Vec<String>> {
    let Some(value) = extract_json_value(content) else {
        return Err(vec!["输出不是有效的 JSON。".to_string()]);
    };
    let Some(obj) = value.as_object() else {
        return Err(vec!["输出必须是 JSON 对象。".to_string()]);
    };
    let Some(arr) = obj.get("translations").and_then(|v| v.as_array()) else {
        return Err(vec!["缺少 translations 数组。".to_string()]);
    };

    let mut errors: Vec<String> = Vec::new();
    let mut map: HashMap<String, String> = HashMap::new();
    for (i, item) in arr.iter().enumerate() {
        let Some(o) = item.as_object() else {
            errors.push(format!("translations[{i}] 不是对象。"));
            continue;
        };
        let Some(id) = o.get("blockId").and_then(|v| v.as_str()) else {
            errors.push(format!("translations[{i}] 缺少字符串 blockId。"));
            continue;
        };
        let id = id.trim().to_string();
        let Some(text) = o.get("text").and_then(|v| v.as_str()) else {
            errors.push(format!("blockId「{id}」缺少字符串 text。"));
            continue;
        };
        if map.contains_key(&id) {
            errors.push(format!("blockId「{id}」重复出现。"));
            continue;
        }
        map.insert(id, text.to_string());
    }

    let known: HashSet<&str> = blocks.iter().map(|b| b.block_id.as_str()).collect();
    let mut extra: Vec<&String> = map.keys().filter(|id| !known.contains(id.as_str())).collect();
    extra.sort();
    for id in extra {
        errors.push(format!("多余的 blockId「{id}」。"));
    }

    let mut out: Vec<String> = Vec::with_capacity(blocks.len());
    for b in blocks {
        match map.get(&b.block_id) {
            None => errors.push(format!("缺少 blockId「{}」的译文。", b.block_id)),
            Some(text) => match validate_translation_text(text, &b.text) {
                Ok(clean) => out.push(clean),
                Err(e) => errors.push(format!("blockId「{}」{e}", b.block_id)),
            },
        }
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(errors)
    }
}

fn map_chat_error(err: &provider::ProviderError) -> (String, String) {
    let message = match err.class.as_str() {
        "auth_error" => "AI 服务鉴权失败，请检查设置中的密钥是否正确。".to_string(),
        "rate_limited" => "AI 服务请求过于频繁（限流），请稍后再试。".to_string(),
        "timeout" => "AI 服务响应超时，请稍后重试。".to_string(),
        "network_error" => "无法连接 AI 服务，请检查网络后重试。".to_string(),
        "not_found" => "当前配置的 AI 模型不可用，请检查设置中的模型名称。".to_string(),
        "cancelled" => "翻译已取消。".to_string(),
        "parse_error" => "AI 服务返回了无法解析的结果，请稍后重试。".to_string(),
        _ => format!("AI 服务调用失败（{}），请稍后重试。", err.class),
    };
    (STATUS_PROVIDER_ERROR.to_string(), message)
}

/// 对一批块调用 chat，严格校验 JSON；失败时最多带反馈重试到 3 次（总计）。
fn translate_batch(
    provider_row: &credentials::ProviderRow,
    secret: &str,
    blocks: &[&AnalyzedBlock],
) -> Result<Vec<String>, BatchFailure> {
    let base_prompt = build_batch_prompt(blocks);
    let mut last_errors: Vec<String> = Vec::new();
    let mut last_content = String::new();
    for attempt in 0..MAX_TRANSLATION_ATTEMPTS {
        let prompt = if attempt == 0 {
            base_prompt.clone()
        } else {
            build_retry_prompt(&base_prompt, &last_errors, &last_content)
        };
        match provider::chat_completion(provider_row, secret, &prompt, CHAT_TIMEOUT_MS, None) {
            Ok(resp) => match parse_batch_response(&resp.content, blocks) {
                Ok(texts) => return Ok(texts),
                Err(errors) => {
                    last_errors = errors;
                    last_content = resp.content;
                    if attempt + 1 >= MAX_TRANSLATION_ATTEMPTS {
                        let first = last_errors.first().cloned().unwrap_or_default();
                        return Err(BatchFailure {
                            status: STATUS_INVALID_OUTPUT.to_string(),
                            message: format!(
                                "模型连续 {MAX_TRANSLATION_ATTEMPTS} 次未按格式返回译文：{first}"
                            ),
                        });
                    }
                }
            },
            Err(err) => {
                let (status, message) = map_chat_error(&err);
                return Err(BatchFailure { status, message });
            }
        }
    }
    Err(BatchFailure {
        status: STATUS_INVALID_OUTPUT.to_string(),
        message: "模型未返回可用译文。".to_string(),
    })
}

// ---------------------------------------------------------------------------
// 公共入口：plan
// ---------------------------------------------------------------------------

pub fn layout_translation_plan(
    conn: &Connection,
    data_dir: &Path,
    request: &LayoutPlanRequest,
) -> Result<LayoutPlan, String> {
    let document_id = request.document_id.trim();
    if document_id.is_empty() {
        return Err("缺少文档 ID（documentId）。".to_string());
    }
    let target_language = normalize_target_language(&request.target_language)?;
    let doc = load_doc_info(conn, document_id)?;
    let access = load_chat_access(conn).map_err(|e| e.message())?;
    let (ocr, ocr_cached) = ensure_ocr(conn, data_dir, &doc, &access).map_err(|e| e.message)?;
    let total_pages = resolve_total_pages(&ocr, doc.page_count);
    if total_pages == 0 {
        return Err("文档没有可翻译的页面。".to_string());
    }
    let analyzed = analyze_ocr(&ocr, total_pages);
    let cache_path = translation_cache_path(
        data_dir,
        &doc.id,
        &target_language,
        &access.provider.id,
        &access.provider.model,
    );
    let cache = load_translation_cache(&cache_path);
    Ok(build_plan_from_ocr(
        request.request_id.trim(),
        &doc.id,
        &target_language,
        total_pages,
        &analyzed,
        &access.provider.id,
        &access.provider.model,
        ocr_cached,
        &cache,
    ))
}

// ---------------------------------------------------------------------------
// 公共入口：run
// ---------------------------------------------------------------------------

pub fn layout_translation_run(
    conn: &Connection,
    data_dir: &Path,
    request: &LayoutRunRequest,
) -> LayoutRunOutcome {
    let request_id = request.request_id.trim().to_string();
    let fail = |status: &str, message: String, warnings: Vec<String>| LayoutRunOutcome {
        request_id: request_id.clone(),
        status: status.to_string(),
        message: Some(message),
        pages: Vec::new(),
        stats: LayoutRunStats::default(),
        warnings,
    };

    let document_id = request.document_id.trim();
    if document_id.is_empty() {
        return fail(
            STATUS_INVALID_REQUEST,
            "缺少文档 ID（documentId）。".to_string(),
            Vec::new(),
        );
    }
    let target_language = match normalize_target_language(&request.target_language) {
        Ok(v) => v,
        Err(m) => return fail(STATUS_INVALID_REQUEST, m, Vec::new()),
    };
    if request.pages.is_empty() {
        return fail(
            STATUS_INVALID_REQUEST,
            "请至少选择一页再开始翻译。".to_string(),
            Vec::new(),
        );
    }
    let doc = match load_doc_info(conn, document_id) {
        Ok(d) => d,
        Err(m) => return fail(STATUS_INVALID_REQUEST, m, Vec::new()),
    };
    let access = match load_chat_access(conn) {
        Ok(a) => a,
        Err(e) => return fail(e.status(), e.message(), Vec::new()),
    };
    let (ocr, ocr_cached) = match ensure_ocr(conn, data_dir, &doc, &access) {
        Ok(v) => v,
        Err(e) => return fail(STATUS_OCR_ERROR, e.message, Vec::new()),
    };
    let total_pages = resolve_total_pages(&ocr, doc.page_count);
    if total_pages == 0 {
        return fail(
            STATUS_INVALID_REQUEST,
            "文档没有可翻译的页面。".to_string(),
            Vec::new(),
        );
    }
    let analyzed = analyze_ocr(&ocr, total_pages);

    let mut selected: Vec<usize> = request.pages.clone();
    selected.sort_unstable();
    selected.dedup();
    for &p in &selected {
        if p >= total_pages {
            return fail(
                STATUS_INVALID_REQUEST,
                format!(
                    "页码超出文档范围：第 {} 页（文档共 {} 页）。",
                    p + 1,
                    total_pages
                ),
                Vec::new(),
            );
        }
    }

    let cache_path = translation_cache_path(
        data_dir,
        &doc.id,
        &target_language,
        &access.provider.id,
        &access.provider.model,
    );
    let mut cache = load_translation_cache(&cache_path);

    let mut pages_out: Vec<LayoutRunPage> = Vec::new();
    let mut translated = 0usize;
    let mut cached_blocks = 0usize;
    let mut skipped = 0usize;
    let mut failure: Option<(String, String)> = None;

    'pages: for &page_index in &selected {
        let ap = &analyzed.pages[page_index];
        if !ap.layout_ok {
            pages_out.push(LayoutRunPage {
                page_index,
                page_number: page_index + 1,
                layout_ok: false,
                reason: ap.note.clone(),
                blocks: Vec::new(),
            });
            continue;
        }

        let mut blocks: Vec<LayoutRunBlock> = ap
            .blocks
            .iter()
            .map(|b| LayoutRunBlock {
                block_id: b.block_id.clone(),
                kind: b.label.clone(),
                x: b.x,
                y: b.y,
                w: b.w,
                h: b.h,
                source_text: b.text.clone(),
                translation: None,
                translatable: b.translatable,
                reason: b.reason.clone(),
            })
            .collect();
        for b in &ap.blocks {
            if !b.translatable {
                skipped += 1;
            }
        }

        let mut pending: Vec<usize> = Vec::new();
        for (bi, b) in ap.blocks.iter().enumerate() {
            if !b.translatable {
                continue;
            }
            let key = translation_cache_key(
                &b.block_id,
                &b.text,
                LAYOUT_PROMPT_VERSION,
                &access.provider.id,
                &access.provider.model,
                &target_language,
            );
            if let Some(text) = cache.entries.get(&key) {
                if !text.trim().is_empty() {
                    blocks[bi].translation = Some(text.clone());
                    cached_blocks += 1;
                    continue;
                }
            }
            pending.push(bi);
        }

        let mut batch_start = 0usize;
        let mut failed = false;
        'batches: while batch_start < pending.len() {
            let mut batch_indices: Vec<usize> = Vec::new();
            let mut chars = 0usize;
            while batch_start < pending.len() && batch_indices.len() < MAX_BATCH_BLOCKS {
                let bi = pending[batch_start];
                let c = char_count(&ap.blocks[bi].text);
                if !batch_indices.is_empty() && chars + c > MAX_BATCH_CHARS {
                    break;
                }
                batch_indices.push(bi);
                chars += c;
                batch_start += 1;
            }
            let refs: Vec<&AnalyzedBlock> = batch_indices
                .iter()
                .map(|&bi| &ap.blocks[bi])
                .collect();
            match translate_batch(&access.provider, &access.secret, &refs) {
                Ok(texts) => {
                    for (k, &bi) in batch_indices.iter().enumerate() {
                        let text = texts.get(k).cloned().unwrap_or_default();
                        let source = &ap.blocks[bi];
                        let key = translation_cache_key(
                            &source.block_id,
                            &source.text,
                            LAYOUT_PROMPT_VERSION,
                            &access.provider.id,
                            &access.provider.model,
                            &target_language,
                        );
                        cache.entries.insert(key, text.clone());
                        blocks[bi].translation = Some(text);
                        translated += 1;
                    }
                    save_translation_cache(&cache_path, &cache);
                }
                Err(f) => {
                    for &bi in &batch_indices {
                        blocks[bi].translatable = false;
                        blocks[bi].translation = None;
                        blocks[bi].reason = Some("翻译调用失败，已保留原文".to_string());
                        skipped += 1;
                    }
                    failure = Some((f.status, f.message));
                    failed = true;
                    break 'batches;
                }
            }
        }

        pages_out.push(LayoutRunPage {
            page_index,
            page_number: page_index + 1,
            layout_ok: true,
            reason: None,
            blocks,
        });
        if failed {
            break 'pages;
        }
    }

    let mut warnings: Vec<String> = analyzed
        .warnings
        .iter()
        .filter(|(pi, _)| selected.contains(pi))
        .map(|(_, w)| w.clone())
        .collect();

    let (status, message) = match failure {
        Some((fstatus, fmsg)) => {
            if translated + cached_blocks > 0 {
                (
                    STATUS_PARTIAL.to_string(),
                    Some(format!("部分页面翻译失败：{fmsg}")),
                )
            } else {
                (fstatus, Some(fmsg))
            }
        }
        None => (STATUS_SUCCESS.to_string(), None),
    };
    if status == STATUS_PARTIAL {
        warnings.push(
            "部分页面翻译失败，已保留成功翻译的内容；可重试未完成页面（已缓存块不会重复计费）。"
                .to_string(),
        );
    }

    LayoutRunOutcome {
        request_id,
        status,
        message,
        pages: pages_out.clone(),
        stats: LayoutRunStats {
            pages: pages_out.len(),
            translated_blocks: translated,
            cached_blocks,
            skipped_blocks: skipped,
            ocr_cached,
            ocr_cost_cny: ocr_cost_cny(total_pages),
        },
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn line(label: &str, text: &str) -> String {
        format!("<｜ref｜>{label}<｜/ref｜><｜box｜>[[10,20,900,60]]<｜/box｜> {text}")
    }

    fn page(index: usize, lines: &[String], finish: &str) -> OcrPage {
        OcrPage {
            index,
            text: lines.join("\n"),
            finish_reason: finish.to_string(),
        }
    }

    fn ocr_doc(pages: Vec<OcrPage>) -> OcrResponse {
        OcrResponse {
            id: "ocr-test".into(),
            object: "ocr".into(),
            created: None,
            purpose: "rich_layout_recognition".into(),
            page_count: Some(pages.len()),
            pages,
            usage: json!({"input_tokens": 1}),
        }
    }

    fn analyzed_block(id: &str, text: &str) -> AnalyzedBlock {
        AnalyzedBlock {
            block_id: id.to_string(),
            label: "text".into(),
            x: 0.1,
            y: 0.2,
            w: 0.8,
            h: 0.05,
            text: text.to_string(),
            translatable: true,
            reason: None,
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "rr_layout_{tag}_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../build/ocr-verify")
            .join(name)
    }

    fn load_sample(name: &str) -> Option<OcrResponse> {
        let text = fs::read_to_string(sample_path(name)).ok()?;
        serde_json::from_str(&text).ok()
    }

    // ---- OCR markdown 解析 ----

    #[test]
    fn tagged_line_parser_accepts_real_layout_markdown() {
        let parsed = parse_tagged_line(
            "<｜ref｜>text<｜/ref｜><｜box｜>[[316,116,899,226]]<｜/box｜> Here is the text",
        )
        .expect("standard tagged line");
        assert_eq!(parsed.0, "text");
        assert_eq!((parsed.1, parsed.2, parsed.3, parsed.4), (316.0, 116.0, 899.0, 226.0));
        assert_eq!(parsed.5, "Here is the text");

        // 实机 42p OCR 的截断尾行：image 只有坐标、没有 </box｜> 也没有文本。
        let no_box =
            parse_tagged_line("<｜ref｜>image<｜/ref｜><｜box｜>[[10,20,30,40]]").expect("no tail tag");
        assert_eq!(no_box.0, "image");
        assert_eq!(no_box.5, "");

        // 实机 p35 截断行：坐标不完整 → 必须丢弃且不能 panic。
        assert!(parse_tagged_line("<｜ref｜>text<｜/ref｜><｜box｜>[[296,635,309").is_none());
        assert!(parse_tagged_line("just a continuation line").is_none());
        assert!(parse_tagged_line("<｜ref｜>text<｜/ref｜>").is_none());
        assert!(parse_tagged_line("<｜ref｜>text<｜/ref｜><｜box｜>[[1,2,3,abc]]").is_none());
    }

    #[test]
    fn parse_ocr_page_merges_continuations_and_counts_junk() {
        let text = [
            "orphan before any tag".to_string(),
            line("title", "CD4+ T cells impair tumor growth"),
            line("image_caption", "Fig. 1: CD4 T cells control tumor growth."),
            "(A) UMAP of myeloid cells.".to_string(),
            "(B) Growth curves of C10 tumors.".to_string(),
            String::new(),
            line("list", ""),
            "continued inside list".to_string(),
            line("image", ""),
            line("text", "Body line.".to_string().as_str()),
            "<｜ref｜>text<｜/ref｜><｜box｜>[[bad".to_string(),
        ]
        .join("\n");
        let p = parse_ocr_page(&text);
        assert_eq!(p.blocks.len(), 5);
        assert_eq!(p.blocks[0].label, "title");
        assert_eq!(p.blocks[0].text, "CD4+ T cells impair tumor growth");
        assert_eq!(
            p.blocks[1].text,
            "Fig. 1: CD4 T cells control tumor growth.\n(A) UMAP of myeloid cells.\n(B) Growth curves of C10 tumors."
        );
        assert_eq!(p.blocks[2].label, "list");
        assert_eq!(p.blocks[2].text, "continued inside list");
        assert_eq!(p.blocks[3].label, "image");
        assert_eq!(p.blocks[3].text, "");
        assert_eq!(p.blocks[4].text, "Body line.");
        assert_eq!(p.tagged_lines, 5);
        assert_eq!(p.continuations, 3);
        assert_eq!(p.malformed, 1);
        assert_eq!(p.orphan_lines, 1);
        assert_eq!(p.label_counts.get("image_caption"), Some(&1));
        assert_eq!(p.blocks[1].order, 1);
        assert_eq!(p.blocks[4].order, 4);
    }

    // ---- 块过滤规则 ----

    #[test]
    fn classify_block_skips_noise_but_keeps_translatable_text() {
        let cases: &[(&str, &str, bool, Option<&str>)] = &[
            // 可译：标题、正文、图注
            ("title", "CD4+ T cells impair tumor growth via IL-3 and TNF-dependent vascular damage", false, None),
            ("text", "In this study, we examined whether CD4 T cells control tumor growth in vivo.", false, None),
            ("image_caption", "Fig. 1: CD4+ T cells control tumor growth and induce perivascular myeloid clusters.", false, None),
            ("image_footnote", "(A) UMAP of myeloid cells from tumors.", false, None),
            ("caption", "Figure 2. Tumor immune microenvironment.", false, None),
            ("text", "\\( \\mathrm{CD4^{+}} \\) T cells are depleted after treatment with anti-CD4 antibody in vivo.", false, None),
            // 真实正文回归：含行内上标、机构名、DOI 词句的长段正文仍应可译。
            ("text", "In chronic infection, CD4 \\( ^{+} \\) T cells are essential effectors of immune and tissue homeostasis. In addition to controlling cytotoxic functions of CD8 \\( ^{+} \\) T and NK cells, they secrete cytokines that target multiple non-immune tissue components, and are instrumental in limiting tissue damage.", false, None),
            ("text", "Most cancer immunotherapy strategies are focused on direct tumor killing by immune cells, especially T lymphocytes. Clinical and conceptual limitations of these approaches create a need for additional strategies. We identify a tumor stroma-targeting mechanism where tumor antigen-specific CD4 \\( ^{+} \\) T cells inhibit tumor growth through myeloid cell and TNF-dependent vascular damage.", false, None),
            ("text", "All mouse sequence data reported in this study are publicly available on the Gene Expression Omnibus, with the following accession numbers: GSE250124 for scRNAseq. All the other relevant data and materials are available upon request from corresponding authors R.B and R.N.G.", false, None),
            ("text", "The MC38 and MC38-GP cell lines were described before (33). B16-F10 cells were a generous gift from Dr. James Yang (NCI). PyMT and Pan02 cell lines were obtained from Dr. David G. DeNardo and the Frederick National Laboratory for Cancer Research (Frederick, MD, USA). The MHC-II \\( ^{-/-} \\) MC38-GP (C10) cell line was created by Crispr-Cas9 inactivation of the H2-Aa gene.", false, None),
            ("text", "This work was supported by the Intramural Research Programs of the National Cancer Institute, Center for Cancer Research, including a 2021 Flex Synergy award, the Division of Intramural Research of the National Institute of Allergy and Infectious Diseases, NIH, and the Frederick National Laboratory for Cancer Research.", false, None),
            ("text", "Human breast cancer MDA-MB-23 cells were cultured in RPMI-1640 medium with 10% FBS, 4 mM L-glutamine, and 1% penicillin-streptomycin. Matrigel was diluted with RPMI-1640 medium in cell transplantation. Primary antibodies were purchased from HPI Hypoxyprobe, Inc. (Burlington, USA). Secondary antibodies were purchased from Zhongshan Golden Bridge Biotechnology Co., Ltd. (Beijing, China).", false, None),
            // 非白名单 label
            ("header", "Lian et al.", false, Some("页眉")),
            ("footer", "https://doi.org/10.1126/science.ads7910", false, Some("页眉")),
            ("page_number", "21", false, Some("页眉")),
            ("aside_text", "Author Manuscript", false, Some("页眉")),
            ("page_footnote", "1 Present address: Somewhere", false, Some("页眉")),
            ("ref_text", "1. Sharma P, et al. PubMed PMID: 12345.", false, Some("参考文献")),
            ("image", "", false, Some("空文本")),
            ("image_block", "", false, Some("空文本")),
            ("table", "Table 1 | Baseline characteristics", false, Some("图片")),
            ("list", "20. Lian et al.", false, Some("列表")),
            ("unknown_label", "Some text that looks like body copy.", false, Some("非正文")),
            // 文字层面的过滤
            ("text", "Qiaoshi Lian \\( ^{1,*} \\) , Jia Nie \\( ^{1,*} \\) , Xiaolun Sun \\( ^{1,*} \\)", false, Some("作者")),
            ("text", "Lian et al.", false, Some("作者")),
            ("text", "\\( ^{1} \\) Lymphocyte Biology Section, Laboratory of Immune System Biology, National Institute of Allergy and Infectious Diseases, National Institutes of Health, Bethesda, MD 20892, USA.", false, Some("作者单位")),
            ("text", "Science. 2026 June 18; 392(6804): eads7910. doi:10.1126/science.ads7910.", false, Some("引用信息")),
            ("text", "eLife. 2025 Jan 3;12:RP12345.", false, Some("引用信息")),
            ("text", "Published in final edited form as:", false, Some("引用信息")),
            ("text", "Data are available at https://example.org/data.", false, Some("引用信息")),
            ("text", "Correspondence: john@example.com", false, Some("引用信息")),
            ("text", "Author manuscript; available in PMC 2027.", false, Some("引用信息")),
            ("text", "EDITED BY", false, Some("引用信息")),
            ("text", "REVIEWED BY", false, Some("引用信息")),
            ("text", "Check for updates", false, Some("引用信息")),
            ("text", "CITATION", false, Some("引用信息")),
            ("text", "This is an open-access article distributed under the terms of the Creative Commons Attribution License.", false, Some("引用信息")),
            ("text", "1. Sharma P, et al. PubMed PMID: 12345.", false, Some("参考文献条目")),
            ("text", "2) Lian Q, Nie J, Sun X, et al. CD4 T cells. 2021.", false, Some("参考文献条目")),
            ("text", "2019", false, Some("页码")),
            ("text", "Page 12", false, Some("页码")),
            ("text", "•", false, Some("符号")),
            ("text", "\\( \\mathrm{CD4^{+}} = 60\\% \\)", false, Some("公式")),
            ("text", "CD4+ T cells control tumor growth via IL-3 and TNF-dependent vascular damage.", true, Some("跨页重复")),
        ];
        for (label, text, repeated, want_reason) in cases {
            let (translatable, reason) = classify_block(label, text, *repeated);
            match want_reason {
                None => {
                    assert!(translatable, "expected translatable: label={label} text={text}");
                    assert!(reason.is_none());
                }
                Some(needle) => {
                    assert!(!translatable, "expected skip: label={label} text={text}");
                    let got = reason.unwrap_or_default();
                    assert!(
                        got.contains(needle),
                        "reason {got:?} should contain {needle:?} for {text:?}"
                    );
                }
            }
        }
    }

    // ---- 参考文献页识别 ----

    fn synthetic_reference_lines(start: usize, count: usize) -> String {
        (start..start + count)
            .map(|i| {
                format!(
                    "{i}. Author A, Author B. Title of reference number {i}. Journal of Science. 2021;12(3):1-10. [PubMed] 123456{i}."
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn reference_detection_follows_heading_and_stops_at_legends() {
        let pages = vec![
            "Introduction\nCD4+ T cells control tumor growth and induce perivascular myeloid clusters in mice.\n".to_string(),
            format!("References and Notes:\n{}", synthetic_reference_lines(1, 12)),
            synthetic_reference_lines(13, 12),
            "Fig. 1: CD4+ T cells control tumor growth.\n(A) UMAP of myeloid cells from tumors.\n(B) Growth curves of C10 tumors.\n".to_string(),
            "Data availability\nAll data are available in the manuscript.\n".to_string(),
        ];
        assert_eq!(detect_reference_pages_ocr(&pages), vec![1, 2]);

        // 图版页即使带少量 ref_text 也不应被继续当作参考文献页。
        let mut with_small_ref_text = pages.clone();
        with_small_ref_text.push(
            "Fig. 2: Tumor transcriptomic profiling.\n1. Cell state annotation chart label.\n2. Marker gene expression.\n"
                .to_string(),
        );
        assert_eq!(detect_reference_pages_ocr(&with_small_ref_text), vec![1, 2]);

        // 没有参考文献标题时，即使有 PubMed 条目也不从中间开始误判。
        let no_heading = vec![synthetic_reference_lines(1, 12)];
        assert!(detect_reference_pages_ocr(&no_heading).is_empty());
    }

    // ---- 真实 OCR 样例回归 ----

    #[test]
    fn real_ocr_samples_detect_reference_pages_and_layout_failures() {
        let Some(user) = load_sample("user-42p-rich.json") else {
            eprintln!("skip: build/ocr-verify/user-42p-rich.json not present");
            return;
        };
        let analyzed = analyze_ocr(&user, 42);
        assert_eq!(analyzed.pages.len(), 42);
        assert_eq!(analyzed.reference_pages, vec![20, 21, 22, 23, 24]);
        let failed: Vec<usize> = analyzed
            .pages
            .iter()
            .filter(|p| !p.layout_ok)
            .map(|p| p.page_index)
            .collect();
        assert_eq!(failed, vec![30, 32, 34]);
        // 第 26 页起是 Figure legends，不能误判为参考文献，且图注可译。
        assert!(!analyzed.reference_pages.contains(&25));
        assert!(analyzed.pages[25].layout_ok);
        assert!(analyzed.pages[25]
            .blocks
            .iter()
            .any(|b| b.translatable && b.label == "image_caption"));
        // 参考文献页不是 layout 失败页（可被用户主动选择）。
        for idx in &analyzed.reference_pages {
            assert!(analyzed.pages[*idx].layout_ok, "ref page {idx} should be layout ok");
        }
        // 首页的作者/单位/期刊元数据应被 skip；标题与正文应保留。
        let p0 = &analyzed.pages[0];
        assert!(p0.blocks.iter().any(|b| b.translatable && b.label == "title"));
        assert!(p0
            .blocks
            .iter()
            .any(|b| !b.translatable && b.reason.as_deref().unwrap_or_default().contains("作者单位")));
        assert!(p0
            .blocks
            .iter()
            .any(|b| !b.translatable && b.reason.as_deref().unwrap_or_default().contains("作者姓名")));
        assert!(p0
            .blocks
            .iter()
            .any(|b| !b.translatable && b.reason.as_deref().unwrap_or_default().contains("引用信息")));
        // 被识别为 layout 失败的页面没有任何可译块（保留原文，不参与翻译）。
        for idx in [30usize, 32, 34] {
            let p = &analyzed.pages[idx];
            assert!(!p.layout_ok);
            assert!(p.note.as_deref().unwrap_or_default().contains("版式识别失败"));
            assert!(p.blocks.is_empty());
        }

        // 15 页 fimmu：参考文献在第 14/15 页（0-based 13/14），5–7 页为版式失败。
        if let Some(fimmu) = load_sample("fimmu-15p-rich.json") {
            let a = analyze_ocr(&fimmu, 15);
            assert_eq!(a.reference_pages, vec![13, 14]);
            let failed: Vec<usize> = a
                .pages
                .iter()
                .filter(|p| !p.layout_ok)
                .map(|p| p.page_index)
                .collect();
            assert_eq!(failed, vec![4, 5, 6]);
        }
        // 双栏论文：标题/正文都可译，无参考文献页、无版式失败页。
        if let Some(two) = load_sample("two-column-rich.json") {
            let a = analyze_ocr(&two, 2);
            assert!(a.reference_pages.is_empty());
            assert!(a.pages.iter().all(|p| p.layout_ok));
            assert!(a.pages.iter().map(|p| p.blocks.iter().filter(|b| b.translatable).count()).sum::<usize>() >= 9);
        }
    }

    // ---- 计划计算 / 缓存 / token 估算 ----

    fn synthetic_three_page_doc() -> (OcrResponse, String, String, String, String) {
        let title = "CD4+ T cells impair tumor growth via IL-3 and TNF-dependent vascular damage".to_string();
        let body1 = "In this study, we examined whether CD4 T cells control tumor growth in vivo.".to_string();
        let caption = "Fig. 1: CD4+ T cells control tumor growth and induce perivascular myeloid clusters.".to_string();
        let body2 = "Tumor growth was monitored every other day using caliper measurements.".to_string();
        let mut refs: Vec<String> = vec![line("title", "References and Notes:")];
        for i in 1..=8 {
            refs.push(line(
                "ref_text",
                &format!("{i}. Author A, Author B. Reference title {i}. Journal. 2021. [PubMed] 12345{i}."),
            ));
        }
        let ocr = ocr_doc(vec![
            page(0, &[line("title", &title), line("text", &body1)], "stop"),
            page(1, &[line("image_caption", &caption), line("text", &body2)], "stop"),
            page(2, &refs, "stop"),
        ]);
        (ocr, title, body1, caption, body2)
    }

    #[test]
    fn plan_breakdown_counts_tokens_and_cache_for_all_pages() {
        let (ocr, title, body1, caption, body2) = synthetic_three_page_doc();
        let analyzed = analyze_ocr(&ocr, 3);
        assert_eq!(analyzed.reference_pages, vec![2]);

        let mut cache = TranslationCacheFile::default();
        let body1_id = make_block_id(0, 1, "text", &body1);
        let body1_key = translation_cache_key(
            &body1_id,
            &body1,
            LAYOUT_PROMPT_VERSION,
            "prov_chat",
            "deepseek-chat",
            "zh-Hans",
        );
        cache.entries.insert(
            body1_key,
            "在本研究中，我们检验了 CD4 T 细胞是否在体内控制肿瘤生长。".into(),
        );

        let plan = build_plan_from_ocr(
            "req-plan-1",
            "doc-1",
            "zh-Hans",
            3,
            &analyzed,
            "prov_chat",
            "deepseek-chat",
            false,
            &cache,
        );
        assert_eq!(plan.request_id, "req-plan-1");
        assert_eq!(plan.document_id, "doc-1");
        assert_eq!(plan.target_language, "zh-Hans");
        assert_eq!(plan.ocr_pages, 3);
        assert_eq!(plan.ocr_cost_cny, 0.0045);
        assert!(!plan.ocr_cached);
        assert_eq!(plan.reference_pages, vec![2]);
        assert_eq!(plan.pages.len(), 3);

        let p0 = &plan.pages[0];
        assert_eq!((p0.page_index, p0.page_number), (0, 1));
        assert!(!p0.is_reference);
        assert!(p0.layout_ok);
        assert_eq!(p0.eligible_blocks, 2);
        assert_eq!(p0.cached_blocks, 1);
        assert_eq!(p0.new_blocks, 1);
        let p0_chars = char_count(&title) as i64 + char_count(&body1) as i64;
        assert_eq!(p0.char_count, p0_chars);
        assert_eq!(p0.estimated_input_tokens, (char_count(&title) as i64 + 3) / 4);
        assert_eq!(p0.estimated_output_tokens, (char_count(&title) as i64 * 3 / 2 + 3) / 4);

        let p1 = &plan.pages[1];
        assert_eq!((p1.page_index, p1.page_number), (1, 2));
        assert_eq!(p1.eligible_blocks, 2);
        assert_eq!(p1.cached_blocks, 0);
        assert_eq!(p1.new_blocks, 2);
        let p1_chars = char_count(&caption) as i64 + char_count(&body2) as i64;
        assert_eq!(p1.char_count, p1_chars);
        assert_eq!(p1.estimated_input_tokens, (p1_chars + 3) / 4);
        assert_eq!(p1.estimated_output_tokens, (p1_chars * 3 / 2 + 3) / 4);

        let p2 = &plan.pages[2];
        assert!(p2.is_reference);
        assert!(p2.layout_ok);
        // 参考文献页的 ref_text 不译；标题块仍计入 eligible，供用户主动选择时计费。
        assert_eq!(p2.eligible_blocks, 1);
        assert!(p2.estimated_input_tokens > 0);

        // JSON 契约（camelCase）。
        let value = serde_json::to_value(&plan).unwrap();
        for key in [
            "requestId",
            "planId",
            "documentId",
            "targetLanguage",
            "ocrPages",
            "ocrCostCny",
            "ocrCached",
            "referencePages",
            "pages",
            "warnings",
        ] {
            assert!(value.get(key).is_some(), "plan missing key {key}");
        }
        assert_eq!(value["ocrPages"], 3);
        assert_eq!(value["referencePages"], json!([2]));
        let p0_value = &value["pages"][0];
        for key in [
            "pageIndex",
            "pageNumber",
            "charCount",
            "eligibleBlocks",
            "cachedBlocks",
            "newBlocks",
            "estimatedInputTokens",
            "estimatedOutputTokens",
            "isReference",
            "layoutOk",
        ] {
            assert!(p0_value.get(key).is_some(), "plan page missing key {key}");
        }
        assert!(p0_value.get("note").is_none());
        assert!(plan.plan_id.starts_with("layout-"));
    }

    #[test]
    fn plan_marks_layout_failures_and_zeroes_their_tokens() {
        let mut img_lines: Vec<String> = Vec::new();
        img_lines.push(line("image", ""));
        img_lines.push(line("image", ""));
        for _ in 0..320 {
            img_lines.push(line("image", ""));
        }
        let ocr = ocr_doc(vec![
            page(0, &[line("text", "In this study, we examined CD4 T cells.")], "stop"),
            page(1, &[line("text", "Truncated page body text.")], "length"),
            page(2, &img_lines, "stop"),
            page(3, &[line("image", "")], "stop"),
        ]);
        let analyzed = analyze_ocr(&ocr, 4);
        assert!(analyzed.pages[0].layout_ok);
        assert!(!analyzed.pages[1].layout_ok);
        assert!(analyzed.pages[1].note.as_deref().unwrap_or("").contains("截断"));
        assert!(!analyzed.pages[2].layout_ok);
        assert!(analyzed.pages[2].note.as_deref().unwrap_or("").contains("图片"));
        assert!(!analyzed.pages[3].layout_ok);
        assert!(analyzed.pages[3].note.as_deref().unwrap_or("").contains("未识别到可用内容"));

        let plan = build_plan_from_ocr(
            "req-fail",
            "doc-1",
            "zh-Hans",
            4,
            &analyzed,
            "prov_chat",
            "deepseek-chat",
            true,
            &TranslationCacheFile::default(),
        );
        assert!(plan.ocr_cached);
        assert_eq!(plan.ocr_cost_cny, 0.006);
        assert!(plan.pages[0].layout_ok && plan.pages[0].eligible_blocks == 1);
        for idx in [1usize, 2, 3] {
            let p = &plan.pages[idx];
            assert!(!p.layout_ok);
            assert!(p.note.is_some());
            assert_eq!(p.eligible_blocks, 0);
            assert_eq!(p.new_blocks, 0);
            assert_eq!(p.estimated_input_tokens, 0);
            assert_eq!(p.estimated_output_tokens, 0);
        }
        // layoutOk=false 的页在 JSON 中带 note。
        let value = serde_json::to_value(&plan).unwrap();
        assert!(value["pages"][1]["note"].as_str().unwrap().contains("截断"));
    }

    #[test]
    fn plan_id_is_stable_and_changes_with_content_or_target() {
        let (ocr, _, _, _, _) = synthetic_three_page_doc();
        let analyzed = analyze_ocr(&ocr, 3);
        let a = compute_plan_id("doc-1", "zh-Hans", "p", "m", 3, &analyzed);
        let b = compute_plan_id("doc-1", "zh-Hans", "p", "m", 3, &analyzed);
        assert_eq!(a, b);
        let c = compute_plan_id("doc-1", "en", "p", "m", 3, &analyzed);
        assert_ne!(a, c);
        let d = compute_plan_id("doc-1", "zh-Hans", "p", "other-model", 3, &analyzed);
        assert_ne!(a, d);
        let mut changed = analyzed.clone();
        changed.pages[0].blocks[0].text.push('!');
        let e = compute_plan_id("doc-1", "zh-Hans", "p", "m", 3, &changed);
        assert_ne!(a, e);
    }

    #[test]
    fn ocr_and_translation_caches_roundtrip_on_disk() {
        let dir = temp_dir("cache");
        let key = "abc123";
        assert!(read_ocr_cache(&dir, key).is_none());
        let ocr = ocr_doc(vec![page(0, &[line("text", "Some body text.")], "stop")]);
        write_ocr_cache(&dir, key, &ocr);
        let loaded = read_ocr_cache(&dir, key).expect("cached OCR");
        assert_eq!(loaded.pages.len(), 1);
        assert_eq!(loaded.pages[0].text, "<｜ref｜>text<｜/ref｜><｜box｜>[[10,20,900,60]]<｜/box｜> Some body text.");
        assert!(ocr_cache_path(&dir, key).exists());

        let path = translation_cache_path(&dir, "doc-1", "zh-Hans", "prov_chat", "deepseek-chat");
        let mut cache = load_translation_cache(&path);
        assert!(cache.entries.is_empty());
        cache.entries.insert("k1".into(), "中文译文".into());
        save_translation_cache(&path, &cache);
        let loaded = load_translation_cache(&path);
        assert_eq!(loaded.entries.get("k1").map(String::as_str), Some("中文译文"));

        // 损坏的缓存文件按空缓存处理，不 panic、不阻断翻译。
        fs::write(&path, "{not json").unwrap();
        assert!(load_translation_cache(&path).entries.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn translation_cache_key_changes_with_every_relevant_input() {
        let base = translation_cache_key("blk", "text", "v1", "p", "m", "zh-Hans");
        assert_eq!(base, translation_cache_key("blk", "text", "v1", "p", "m", "zh-Hans"));
        assert_ne!(base, translation_cache_key("blk2", "text", "v1", "p", "m", "zh-Hans"));
        assert_ne!(base, translation_cache_key("blk", "text2", "v1", "p", "m", "zh-Hans"));
        assert_ne!(base, translation_cache_key("blk", "text", "v2", "p", "m", "zh-Hans"));
        assert_ne!(base, translation_cache_key("blk", "text", "v1", "p2", "m", "zh-Hans"));
        assert_ne!(base, translation_cache_key("blk", "text", "v1", "p", "m2", "zh-Hans"));
        assert_ne!(base, translation_cache_key("blk", "text", "v1", "p", "m", "en"));
        assert_eq!(base.len(), 64);
        // 同一 block 文本 → 稳定 blockId；文本变化 → 新 blockId。
        let id1 = make_block_id(2, 5, "text", "Body text.");
        let id2 = make_block_id(2, 5, "text", "Body text.");
        let id3 = make_block_id(2, 5, "text", "Body text!");
        assert_eq!(id1, id2);
        assert_ne!(id1, id3);
        assert!(id1.starts_with("lay-02-005-"));
    }

    // ---- JSON 答案校验 ----

    #[test]
    fn batch_response_parsing_accepts_plain_fenced_and_prose_wrapped_json() {
        let b1 = analyzed_block("lay-00-000-aaaa1111", "In this study, we examined whether CD4 T cells control tumor growth in vivo.");
        let b2 = analyzed_block("lay-00-001-bbbb2222", "Tumor growth was monitored every other day using caliper measurements.");
        let blocks = vec![&b1, &b2];
        let good = r#"{"translations":[{"blockId":"lay-00-000-aaaa1111","text":"在本研究中，我们检验了 CD4 T 细胞是否在体内控制肿瘤生长。"},{"blockId":"lay-00-001-bbbb2222","text":"每隔一天用卡尺测量监测肿瘤生长。"}]}"#;
        let expected = vec![
            "在本研究中，我们检验了 CD4 T 细胞是否在体内控制肿瘤生长。".to_string(),
            "每隔一天用卡尺测量监测肿瘤生长。".to_string(),
        ];
        assert_eq!(parse_batch_response(good, &blocks).unwrap(), expected);

        let fenced = format!("```json\n{good}\n```");
        assert_eq!(parse_batch_response(&fenced, &blocks).unwrap(), expected);

        let prose = format!("Here is the JSON you asked for:\n{good}\nHope this helps.");
        assert_eq!(parse_batch_response(&prose, &blocks).unwrap(), expected);

        // 顺序不同也应能按 blockId 对齐。
        let reordered = r#"{"translations":[{"blockId":"lay-00-001-bbbb2222","text":"每隔一天用卡尺测量监测肿瘤生长。"},{"blockId":"lay-00-000-aaaa1111","text":"在本研究中，我们检验了 CD4 T 细胞是否在体内控制肿瘤生长。"}]}"#;
        assert_eq!(parse_batch_response(reordered, &blocks).unwrap(), expected);
    }

    #[test]
    fn batch_response_parsing_rejects_malformed_extra_missing_or_untranslated_items() {
        let b1 = analyzed_block("lay-00-000-aaaa1111", "In this study, we examined whether CD4 T cells control tumor growth in vivo.");
        let b2 = analyzed_block("lay-00-001-bbbb2222", "Tumor growth was monitored every other day using caliper measurements.");
        let blocks = vec![&b1, &b2];
        let t1 = "在本研究中，我们检验了 CD4 T 细胞是否在体内控制肿瘤生长。";
        let t2 = "每隔一天用卡尺测量监测肿瘤生长。";

        let json_of = |items: Vec<Value>| -> String { json!({ "translations": items }).to_string() };
        let err_of = |content: &str| -> String { parse_batch_response(content, &blocks).unwrap_err().join("；") };

        // 无效 JSON / 结构错误
        assert!(err_of("not json at all").contains("不是有效的 JSON"));
        assert!(err_of("[]").contains("必须是 JSON 对象"));
        assert!(err_of(r#"{"items":[]}"#).contains("缺少 translations 数组"));
        assert!(err_of(r#"{"translations":"oops"}"#).contains("缺少 translations 数组"));

        // 缺少第二个块
        let e = err_of(&json_of(vec![json!({"blockId":"lay-00-000-aaaa1111","text":t1})]));
        assert!(e.contains("缺少 blockId"), "{e}");

        // 多出未知块
        let e = err_of(&json_of(vec![
            json!({"blockId":"lay-00-000-aaaa1111","text":t1}),
            json!({"blockId":"lay-00-001-bbbb2222","text":t2}),
            json!({"blockId":"lay-99-999-zzzz9999","text":"多余译文"}),
        ]));
        assert!(e.contains("多余"), "{e}");

        // 重复 blockId：其中一条合法，另一条重复。
        let e = err_of(&json_of(vec![
            json!({"blockId":"lay-00-000-aaaa1111","text":t1}),
            json!({"blockId":"lay-00-000-aaaa1111","text":t1}),
            json!({"blockId":"lay-00-001-bbbb2222","text":t2}),
        ]));
        assert!(e.contains("重复"), "{e}");

        // 空文本
        let e = err_of(&json_of(vec![
            json!({"blockId":"lay-00-000-aaaa1111","text":"   "}),
            json!({"blockId":"lay-00-001-bbbb2222","text":t2}),
        ]));
        assert!(e.contains("为空"), "{e}");

        // 原样照抄英文 = 未翻译
        let e = err_of(&json_of(vec![
            json!({"blockId":"lay-00-000-aaaa1111","text":"In this study, we examined whether CD4 T cells control tumor growth in vivo."}),
            json!({"blockId":"lay-00-001-bbbb2222","text":t2}),
        ]));
        assert!(e.contains("相同"), "{e}");

        // 译文不含中文
        let e = err_of(&json_of(vec![
            json!({"blockId":"lay-00-000-aaaa1111","text":"In this study we examined CD4 T cells."}),
            json!({"blockId":"lay-00-001-bbbb2222","text":t2}),
        ]));
        assert!(e.contains("不含中文"), "{e}");

        // 类型错误 / 非对象项
        let e = err_of(&json_of(vec![
            json!({"blockId":"lay-00-000-aaaa1111","text": 123}),
            json!({"blockId":"lay-00-001-bbbb2222","text":t2}),
        ]));
        assert!(e.contains("缺少字符串 text"), "{e}");
        let e = err_of(r#"{"translations":["hello"]}"#);
        assert!(e.contains("不是对象"), "{e}");
        let e = err_of(r#"{"translations":[{"text":"x"}]}"#);
        assert!(e.contains("缺少字符串 blockId"), "{e}");

        // 过长译文（疑似混入非译文内容）
        let huge = "中".repeat(5000);
        let e = err_of(&json_of(vec![
            json!({"blockId":"lay-00-000-aaaa1111","text": huge}),
            json!({"blockId":"lay-00-001-bbbb2222","text":t2}),
        ]));
        assert!(e.contains("长度异常"), "{e}");
    }

    #[test]
    fn batch_prompt_states_strict_json_and_preserves_math_and_blocks() {
        let b1 = analyzed_block(
            "lay-00-000-aaaa1111",
            "CD4\\( ^{+} \\) T cells (Fig. 1) were depleted with anti-CD4 antibody.",
        );
        let b2 = analyzed_block("lay-00-001-bbbb2222", "Tumor growth was monitored every other day.");
        let prompt = build_batch_prompt(&[&b1, &b2]);
        assert!(prompt.contains("\"translations\""));
        assert!(prompt.contains("\"blockId\""));
        assert!(prompt.contains("lay-00-000-aaaa1111"));
        assert!(prompt.contains("lay-00-001-bbbb2222"));
        // 输入块以 JSON 数组形式嵌入，反斜杠在 JSON 字符串中被转义为双反斜杠。
        assert!(prompt.contains(r"CD4\\( ^{+} \\)"));
        assert!(prompt.contains("只输出一个严格 JSON 对象"));
        assert!(prompt.contains("不能遗漏、不能增加、不能重复"));
        assert!(prompt.contains("LaTeX"));
        assert!(prompt.contains("简体中文"));
        // 重试提示必须包含错误原因与上一次回答节选。
        let retry = build_retry_prompt(&prompt, &["缺少 blockId「x」的译文。".to_string()], "{\"translations\":[]}");
        assert!(retry.contains("上次输出未被接受"));
        assert!(retry.contains("缺少 blockId「x」的译文。"));
        assert!(retry.contains("<previous_response>"));
        assert!(retry.contains("{\"translations\":[]}"));
    }

    #[test]
    fn provider_errors_map_to_readable_chinese_messages() {
        let mk = |class: &str| provider::ProviderError {
            class: class.to_string(),
            http_status: None,
            retryable: false,
            provider_request_id: None,
            message: "raw provider error details".to_string(),
        };
        for class in [
            "timeout",
            "network_error",
            "auth_error",
            "rate_limited",
            "not_found",
            "cancelled",
            "parse_error",
            "unexpected_class",
        ] {
            let (status, message) = map_chat_error(&mk(class));
            assert_eq!(status, STATUS_PROVIDER_ERROR, "class={class}");
            assert!(contains_cjk(&message), "message for {class} should be Chinese: {message}");
            assert!(!message.contains("raw provider error"), "raw details must not leak");
        }
        assert!(map_chat_error(&mk("auth_error")).1.contains("鉴权"));
        assert!(map_chat_error(&mk("rate_limited")).1.contains("限流"));
        assert!(map_chat_error(&mk("timeout")).1.contains("超时"));
    }

    #[test]
    fn validation_sanity_helpers_do_not_crash_on_edge_text() {
        assert!(contains_cjk("中文"));
        assert!(!contains_cjk("English only"));
        assert_eq!(char_count("a中b"), 3);
        assert_eq!(truncate_chars("中文abc", 2), "中文");
        assert_eq!(count_four_digit_years("Science. 2026; 1999; 2100; 12345"), 2);
        assert_eq!(count_four_digit_years("no years 123 12 20245"), 0);
        assert!(cjk_ratio("中文中文 and English") > 0.2);
        assert!(cjk_ratio("English only") == 0.0);
        assert_eq!(strip_latex_math("a \\( x^2 \\) b $$y$$ c"), "a  b  c");
        assert!(looks_like_page_number("Page 21"));
        assert!(looks_like_page_number("- 12 -"));
        assert!(!looks_like_page_number("2021 was a good year for science."));
    }

    // ---- 请求 / 响应 serde 契约 ----

    #[test]
    fn serde_contract_is_camel_case_defaulted_and_tolerant_of_unknown_fields() {
        let plan_req: LayoutPlanRequest = serde_json::from_value(json!({
            "requestId": "req-12345678",
            "documentId": "doc-1",
            "targetLanguage": "zh-Hans",
            "extraUnknown": {"ignored": true}
        }))
        .unwrap();
        assert_eq!(plan_req.request_id, "req-12345678");
        assert_eq!(plan_req.document_id, "doc-1");
        assert_eq!(plan_req.target_language, "zh-Hans");
        // 缺省字段可反序列化。
        let defaults: LayoutPlanRequest = serde_json::from_value(json!({})).unwrap();
        assert!(defaults.request_id.is_empty());
        assert_eq!(normalize_target_language(&defaults.target_language).unwrap(), "zh-Hans");

        let run_req: LayoutRunRequest = serde_json::from_value(json!({
            "requestId": "req-12345678",
            "documentId": "doc-1",
            "targetLanguage": "zh-Hans",
            "pages": [0, 2, 2],
            "extraUnknown": 1
        }))
        .unwrap();
        assert_eq!(run_req.pages, vec![0, 2, 2]);
        assert!(normalize_target_language("en").is_err());

        assert_eq!(normalize_target_language("zh-cn").unwrap(), "zh-Hans");

        let outcome = LayoutRunOutcome {
            request_id: "req-12345678".into(),
            status: "success".into(),
            message: None,
            pages: vec![LayoutRunPage {
                page_index: 1,
                page_number: 2,
                layout_ok: true,
                reason: None,
                blocks: vec![
                    LayoutRunBlock {
                        block_id: "lay-01-000-aaaa".into(),
                        kind: "text".into(),
                        x: 0.1,
                        y: 0.2,
                        w: 0.8,
                        h: 0.05,
                        source_text: "Body text.".into(),
                        translation: Some("正文译文。".into()),
                        translatable: true,
                        reason: None,
                    },
                    LayoutRunBlock {
                        block_id: "lay-01-001-bbbb".into(),
                        kind: "image".into(),
                        x: 0.0,
                        y: 0.0,
                        w: 1.0,
                        h: 1.0,
                        source_text: "".into(),
                        translation: None,
                        translatable: false,
                        reason: Some("图片、表格或图表内容，不翻译".into()),
                    },
                ],
            }],
            stats: LayoutRunStats {
                pages: 1,
                translated_blocks: 1,
                cached_blocks: 0,
                skipped_blocks: 1,
                ocr_cached: true,
                ocr_cost_cny: 0.063,
            },
            warnings: vec![],
        };
        let value = serde_json::to_value(&outcome).unwrap();
        assert_eq!(value["requestId"], "req-12345678");
        assert_eq!(value["status"], "success");
        assert!(value.get("message").is_none());
        assert_eq!(value["stats"]["translatedBlocks"], 1);
        assert_eq!(value["stats"]["skippedBlocks"], 1);
        assert_eq!(value["stats"]["ocrCached"], true);
        assert_eq!(value["stats"]["ocrCostCny"], 0.063);
        let page_v = &value["pages"][0];
        assert_eq!(page_v["pageIndex"], 1);
        assert_eq!(page_v["pageNumber"], 2);
        assert_eq!(page_v["layoutOk"], true);
        assert!(page_v.get("reason").is_none());
        let b0 = &page_v["blocks"][0];
        assert_eq!(b0["blockId"], "lay-01-000-aaaa");
        assert_eq!(b0["sourceText"], "Body text.");
        assert_eq!(b0["translation"], "正文译文。");
        assert_eq!(b0["translatable"], true);
        assert!(b0.get("reason").is_none());
        let b1 = &page_v["blocks"][1];
        assert_eq!(b1["translation"], Value::Null);
        assert_eq!(b1["translatable"], false);
        assert!(b1["reason"].as_str().unwrap().contains("图片"));
    }

    #[test]
    fn resolve_total_pages_handles_declared_missing_and_sparse_pages() {
        let mut ocr = ocr_doc(vec![
            page(0, &[line("text", "Body.")], "stop"),
            page(2, &[line("text", "Body two.")], "stop"),
        ]);
        ocr.page_count = None;
        assert_eq!(resolve_total_pages(&ocr, 0), 3);
        assert_eq!(resolve_total_pages(&ocr, 42), 42);
        ocr.page_count = Some(50);
        assert_eq!(resolve_total_pages(&ocr, 42), 50);
        let empty = OcrResponse::default();
        assert_eq!(resolve_total_pages(&empty, 42), 42);
        assert_eq!(resolve_total_pages(&empty, 0), 0);
    }

    // 诊断用（默认忽略）：打印真实 OCR 样例的逐页统计，便于调整过滤规则。
    #[test]
    #[ignore]
    fn probe_real_samples() {
        for name in ["user-42p-rich.json", "fimmu-15p-rich.json", "two-column-rich.json"] {
            let Some(ocr) = load_sample(name) else { continue };
            let total = resolve_total_pages(&ocr, 0);
            let analyzed = analyze_ocr(&ocr, total);
            println!("== {name}: total={total} refs={:?}", analyzed.reference_pages.iter().map(|i| i + 1).collect::<Vec<_>>());
            for p in &analyzed.pages {
                let elig = p.blocks.iter().filter(|b| b.translatable).count();
                let skip = p.blocks.iter().filter(|b| !b.translatable).count();
                println!(
                    "  p{:02} ok={} blocks={} elig={} skip={} note={:?}",
                    p.page_index + 1,
                    p.layout_ok,
                    p.blocks.len(),
                    elig,
                    skip,
                    p.note
                );
            }
            let mut reasons: BTreeMap<String, usize> = BTreeMap::new();
            for p in &analyzed.pages {
                for b in &p.blocks {
                    if let Some(r) = &b.reason {
                        *reasons.entry(r.clone()).or_insert(0) += 1;
                    }
                }
            }
            println!("  reasons={reasons:?}");
            println!("  warnings={:?}", &analyzed.warnings[..analyzed.warnings.len().min(6)]);
            for idx in [0usize, 1, 2, 20, 25, 31] {
                if idx >= analyzed.pages.len() {
                    continue;
                }
                for b in &analyzed.pages[idx].blocks {
                    println!(
                        "    [{}] p{:02} {} {} [{}] -> {:?}",
                        &name[..name.find('-').unwrap_or(name.len())],
                        idx + 1,
                        if b.translatable { "KEEP" } else { "SKIP" },
                        b.label,
                        b.reason.as_deref().unwrap_or(""),
                        truncate_chars(&b.text.replace('\n', " / "), 100)
                    );
                }
            }
            for (idx, page) in analyzed.pages.iter().enumerate() {
                for b in &page.blocks {
                    if let Some(reason) = &b.reason {
                        if reason.contains("作者") && ![0usize, 1, 2, 20, 25, 31].contains(&idx) {
                            println!(
                                "    [{}] p{:02} SKIP {} [{}] -> {:?}",
                                &name[..name.find('-').unwrap_or(name.len())],
                                idx + 1,
                                b.label,
                                reason,
                                truncate_chars(&b.text.replace('\n', " / "), 100)
                            );
                        }
                    }
                }
            }
        }
    }

    fn copy_tree(src: &Path, dst: &Path) {
        fs::create_dir_all(dst).expect("create dst dir");
        for entry in fs::read_dir(src).expect("read src dir") {
            let entry = entry.expect("dir entry");
            let target = dst.join(entry.file_name());
            if entry.file_type().expect("file type").is_dir() {
                copy_tree(&entry.path(), &target);
            } else {
                fs::copy(entry.path(), &target).expect("copy file");
            }
        }
    }

    // 真实 API 冒烟（默认忽略；会消耗极少量 OCR + chat 费用）。用法：
    //   $env:RR_V08_LIVE_DATA_DIR = 'D:\ResearchReaderData\v07-user-data'   # 数据副本
    //   $env:RR_V08_LIVE_PAGES = '1,2,25'                                  # 0-based 页码（默认）
    //   $env:RR_V08_LIVE_WORK = '...'                                      # 可选：复用已有临时工作目录（命中 OCR/译文缓存）
    //   $env:RR_V08_LIVE_EVIDENCE = '...\layout-live-smoke.json'           # 可选：把本次结果落盘为证据 JSON
    //   cargo test --offline --lib live_real_document_smoke -- --ignored --nocapture
    //
    // 只读原副本：把 sqlite 与 pdfs/ 拷到临时目录后迁移/写缓存；密钥由
    // `provider::read_provider_secret` 从凭据存储读取，绝不打印明文。
    #[test]
    #[ignore]
    fn live_real_document_smoke() {
        use std::time::Instant;

        let src = PathBuf::from(
            std::env::var("RR_V08_LIVE_DATA_DIR")
                .unwrap_or_else(|_| "D:\\ResearchReaderData\\v07-user-data".to_string()),
        );
        let work = match std::env::var("RR_V08_LIVE_WORK") {
            Ok(v) if !v.trim().is_empty() => PathBuf::from(v.trim()),
            _ => temp_dir("live"),
        };
        fs::create_dir_all(&work).expect("create work dir");
        let work_db = work.join("research-reader.sqlite3");
        if !work_db.exists() {
            fs::copy(src.join("research-reader.sqlite3"), &work_db).expect("copy sqlite");
            copy_tree(&src.join("pdfs"), &work.join("pdfs"));
        }
        let (conn, _) = crate::db::open_and_migrate(
            &work.join("research-reader.sqlite3"),
            &work.join("backups"),
        )
        .expect("open migrated db copy");
        let (doc_id, doc_page_count): (String, i64) = conn
            .query_row(
                "SELECT id, page_count FROM documents ORDER BY created_at LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("document row");
        println!(
            "LIVE work={} doc={} page_count={}",
            work.display(),
            doc_id,
            doc_page_count
        );

        let plan_req = LayoutPlanRequest {
            request_id: "live-plan-0001".to_string(),
            document_id: doc_id.clone(),
            target_language: "zh-Hans".to_string(),
        };
        let t0 = Instant::now();
        let plan = layout_translation_plan(&conn, &work, &plan_req).expect("live plan");
        let plan1_ms = t0.elapsed().as_millis();
        println!(
            "LIVE plan#1 ms={plan1_ms} ocrPages={} ocrCostCny={} ocrCached={} planId={} refs1={:?}",
            plan.ocr_pages,
            plan.ocr_cost_cny,
            plan.ocr_cached,
            plan.plan_id,
            plan.reference_pages
                .iter()
                .map(|i| i + 1)
                .collect::<Vec<_>>()
        );
        let layout_fail: Vec<usize> = plan
            .pages
            .iter()
            .filter(|p| !p.layout_ok)
            .map(|p| p.page_number)
            .collect();
        let elig_total: i64 = plan.pages.iter().map(|p| p.eligible_blocks).sum();
        let new_total: i64 = plan.pages.iter().map(|p| p.new_blocks).sum();
        let cached_total: i64 = plan.pages.iter().map(|p| p.cached_blocks).sum();
        let chars_total: i64 = plan.pages.iter().map(|p| p.char_count).sum();
        println!(
            "LIVE plan#1 pages={} layoutFalse1={layout_fail:?} eligible={elig_total} new={new_total} cached={cached_total} chars={chars_total} warnings={:?}",
            plan.pages.len(),
            plan.warnings
        );
        let t1 = Instant::now();
        let plan2 = layout_translation_plan(&conn, &work, &plan_req).expect("live plan 2");
        let plan2_ms = t1.elapsed().as_millis();
        println!(
            "LIVE plan#2 ms={} ocrCached={} samePlanId={}",
            plan2_ms,
            plan2.ocr_cached,
            plan2.plan_id == plan.plan_id
        );
        assert!(plan2.ocr_cached, "second plan must hit OCR cache");
        assert_eq!(plan2.plan_id, plan.plan_id);
        assert_eq!(plan2.reference_pages, plan.reference_pages);

        let pages: Vec<usize> = std::env::var("RR_V08_LIVE_PAGES")
            .ok()
            .map(|raw| {
                raw.split(',')
                    .filter_map(|p| p.trim().parse::<usize>().ok())
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec![1, 2, 25]);
        let run_req = LayoutRunRequest {
            request_id: "live-run-0001".to_string(),
            document_id: doc_id.clone(),
            target_language: "zh-Hans".to_string(),
            pages: pages.clone(),
        };
        println!("LIVE run pages0={pages:?}");
        let t2 = Instant::now();
        let out = layout_translation_run(&conn, &work, &run_req);
        let run1_ms = t2.elapsed().as_millis();
        println!(
            "LIVE run#1 ms={run1_ms} status={} message={:?} stats={:?} warnings={:?}",
            out.status, out.message, out.stats, out.warnings
        );
        for pg in &out.pages {
            println!(
                "LIVE page index={} number={} layoutOk={} reason={:?} blocks={}",
                pg.page_index,
                pg.page_number,
                pg.layout_ok,
                pg.reason,
                pg.blocks.len()
            );
            for b in &pg.blocks {
                println!(
                    "  LIVE block id={} kind={} translatable={} reason={:?}\n    src={}\n    zh={}",
                    b.block_id,
                    b.kind,
                    b.translatable,
                    b.reason,
                    truncate_chars(&b.source_text.replace('\n', " / "), 140),
                    truncate_chars(b.translation.as_deref().unwrap_or("<null>"), 260)
                );
            }
        }
        assert_eq!(
            out.status, "success",
            "live run status: {} {:?}",
            out.status, out.message
        );
        assert_eq!(out.pages.len(), pages.len());
        for pg in &out.pages {
            for b in &pg.blocks {
                if b.translatable {
                    let t = b.translation.as_deref().unwrap_or("");
                    assert!(
                        contains_cjk(t),
                        "translatable block must have Chinese translation: {}",
                        b.block_id
                    );
                } else {
                    assert!(b.translation.is_none());
                }
            }
        }
        let t3 = Instant::now();
        let out2 = layout_translation_run(&conn, &work, &run_req);
        let run2_ms = t3.elapsed().as_millis();
        println!(
            "LIVE run#2 ms={} status={} stats={:?}",
            run2_ms,
            out2.status,
            out2.stats
        );
        assert_eq!(out2.status, "success");
        assert_eq!(
            out2.stats.translated_blocks, 0,
            "second run must not translate new blocks"
        );
        assert!(out2.stats.cached_blocks >= out.stats.translated_blocks);
        let plan3 = layout_translation_plan(&conn, &work, &plan_req).expect("plan3");
        for idx in &pages {
            if let Some(p) = plan3.pages.iter().find(|p| p.page_index == *idx) {
                println!(
                    "LIVE plan#3 page={} ok={} isRef={} elig={} cached={} new={} estIn={} estOut={}",
                    p.page_number,
                    p.layout_ok,
                    p.is_reference,
                    p.eligible_blocks,
                    p.cached_blocks,
                    p.new_blocks,
                    p.estimated_input_tokens,
                    p.estimated_output_tokens
                );
            }
        }
        assert!(plan3.ocr_cached);
        if let Ok(ev_path) = std::env::var("RR_V08_LIVE_EVIDENCE") {
            let ev_path = ev_path.trim();
            if !ev_path.is_empty() {
                let payload = json!({
                    "note": "真实 API 冒烟（task-18 v0.8）；数据来自 D:\\ResearchReaderData\\v07-user-data 的临时副本；未记录密钥。",
                    "documentId": doc_id,
                    "documentPageCount": doc_page_count,
                    "timingsMs": {
                        "planFirst": plan1_ms,
                        "planCached": plan2_ms,
                        "runFirst": run1_ms,
                        "runCached": run2_ms
                    },
                    "planFirst": plan,
                    "planCached": plan2,
                    "planAfterRun": plan3,
                    "runFirst": out,
                    "runCached": out2
                });
                if let Some(parent) = Path::new(ev_path).parent() {
                    let _ = fs::create_dir_all(parent);
                }
                fs::write(
                    ev_path,
                    serde_json::to_string_pretty(&payload).unwrap_or_default(),
                )
                .expect("write evidence json");
                println!("LIVE evidence_path={ev_path}");
            }
        }
        println!("LIVE OK work_dir={}", work.display());
    }
}
