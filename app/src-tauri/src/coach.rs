//! v0.5 划词讲解（coach）后端。
//!
//! 两段式讲解：
//! - `words`：挑出真正影响理解的 2–5 个词/短语，用中文给出语境义；
//! - `sentence`：用中文讲清关键句的意思、结构拆分与可迁移的写作动作。
//!
//! 写作知识库（`reference::retrieve` 检索到的内置候选）只作为**隐性提示**喂给模型：
//! 只取 quote、applicability 与 analysis_json 里的 wording/expression 提示，不把
//! candidate_id / reference_id / source_title / attribution 等可识别信息交给模型，
//! 也不要求模型提及或引用它们。所有用户可见输出均为中文（英文只出现在原文片段里）。
//! 模型输出先做宽松 JSON 提取，再逐项校验；校验失败时把具体问题反馈给模型重试一次。
//!
//! 所有可预期失败都以结构化 `CoachResponse`（ok=false + 中文可读 message）返回，
//! 不向 UI 泄漏上游英文错误、HTTP 状态码、密钥或上游请求 ID。

use std::collections::{HashMap, HashSet};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::credentials::{self, ProviderRow};
use crate::provider::{self, ProviderError};
use crate::reference::{self, Candidate, QueryFilters, RetrievalRequest};

const PROMPT_VERSION: &str = "coach.prompt.v1";

const MIN_REQUEST_ID_CHARS: usize = 8;
const MAX_REQUEST_ID_CHARS: usize = 80;
const MAX_SELECTION_CHARS: usize = 2000;
const MAX_NEIGHBOR_CHARS: usize = 500;

const MIN_WORDS: usize = 2;
const MAX_WORDS: usize = 5;
const MAX_WORD_TERM_CHARS: usize = 80;
const MAX_WORD_MEANING_CHARS: usize = 60;

const MIN_PARTS: usize = 2;
const MAX_PARTS: usize = 5;
const MAX_PART_CHARS: usize = 20;
const MAX_PART_NOTE_CHARS: usize = 60;
const MIN_WRITING_LABEL_CHARS: usize = 4;
const MAX_WRITING_LABEL_CHARS: usize = 10;
const MAX_WRITING_POINTS: usize = 3;
const MAX_WRITING_POINT_CHARS: usize = 80;
const MAX_SENTENCE_TRANSLATION_CHARS: usize = 240;
const MAX_SENTENCE_MEANING_CHARS: usize = 260;
const MAX_SENTENCE_TAGS: usize = 5;
const MAX_SENTENCE_TAG_CHARS: usize = 20;

const MAX_LOOKUP_WORD_CHARS: usize = 200;
const MAX_LOOKUP_CONTEXT_CHARS: usize = 2000;
const MAX_LOOKUP_MEANING_CHARS: usize = 120;
const LOOKUP_TIMEOUT_MS: u64 = 45_000;

const MAX_CANDIDATES: usize = 5;
const MAX_GUIDANCE_QUOTE_CHARS: usize = 220;
const MAX_GUIDANCE_FIELD_CHARS: usize = 180;

const WORDS_TIMEOUT_MS: u64 = 45_000;
const SENTENCE_TIMEOUT_MS: u64 = 70_000;
const MAX_MODEL_ATTEMPTS: usize = 2;
const MAX_PREVIOUS_RESPONSE_CHARS: usize = 1200;

const MSG_SELECTION_REQUIRED: &str = "请先选中要讲解的内容。";
const MSG_SELECTION_TOO_LONG: &str = "选中的内容有点长，请选一句或一小段。";
const MSG_NOT_CONFIGURED: &str = "先在设置里填写 AI 密钥，再回来划词。";
const MSG_AUTH: &str = "密钥无效或已过期，请到设置里更新。";
const MSG_RATE_LIMITED: &str = "请求有点频繁，稍等片刻再试。";
const MSG_NETWORK: &str = "AI 服务没有响应，请检查网络后重试。";
const MSG_PROVIDER: &str = "AI 服务暂时不可用，请稍后再试。";
const MSG_MODEL_UNAVAILABLE: &str = "当前模型不可用，请到设置里检查后重试。";
const MSG_CANCELLED: &str = "讲解已取消，请再试一次。";
const MSG_INVALID_OUTPUT: &str = "这次没有整理好讲解，请再试一次。";
const MSG_INTERNAL: &str = "暂时无法读取配置，请稍后再试。";
const MSG_LOOKUP_WORD_REQUIRED: &str = "请选择要查的词或短语。";
const MSG_LOOKUP_WORD_TOO_LONG: &str = "选中的内容有点长，请只选一个词或短语。";
const MSG_LOOKUP_CONTEXT_TOO_LONG: &str = "上下文太长了（最多 2000 字），请缩短后重试。";
const MSG_LOOKUP_NOT_CONFIGURED: &str = "先在设置里填写 AI 密钥，再回来查词。";
const MSG_LOOKUP_INVALID_OUTPUT: &str = "这次没有整理好释义，请再试一次。";

// ------------------------------- wire contract -------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CoachRequest {
    pub request_id: String,
    pub stage: String,
    pub selection_text: String,
    pub document_id: Option<String>,
    pub neighbor_context: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoachWord {
    pub term: String,
    pub meaning: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoachPart {
    pub part: String,
    pub text: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoachWriting {
    pub label: String,
    pub points: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoachSentence {
    /// 原句的准确中文意思（v0.8 新增；旧版缓存结果没有该字段，反序列化为空串）。
    #[serde(default)]
    pub translation: String,
    pub meaning: String,
    pub structure: Vec<CoachPart>,
    pub writing: CoachWriting,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoachError {
    pub code: String,
    pub message: String,
}

/// `coach_selection_cmd` 的返回契约（camelCase）。
///
/// 成功：`{ok:true, requestId, stage, words, sentence, error:null}`；
/// 失败：`{ok:false, requestId, stage, words:[], sentence:null, error:{code,message}}`。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoachResponse {
    pub ok: bool,
    pub request_id: String,
    pub stage: String,
    pub words: Vec<CoachWord>,
    pub sentence: Option<CoachSentence>,
    pub error: Option<CoachError>,
}

/// `lookup_word_cmd` 的请求契约（camelCase）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WordLookupRequest {
    pub request_id: String,
    pub word: String,
    pub context: String,
}

/// `lookup_word_cmd` 的返回契约（camelCase）。
///
/// 成功：`{ok:true, requestId, word:{term,meaning}, error:null}`；
/// 失败：`{ok:false, requestId, word:null, error:{code,message}}`。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WordLookupResponse {
    pub ok: bool,
    pub request_id: String,
    pub word: Option<CoachWord>,
    pub error: Option<CoachError>,
}

// ------------------------------- command entry -------------------------------

/// 划词讲解命令的完整后端流程（`lib.rs` 的 `coach_selection_cmd` 调用）。
pub fn run_coach_selection(conn: &Connection, request: &CoachRequest) -> CoachResponse {
    run_coach(conn, request, None, None)
}

/// 数据库无法打开等内部状态错误时的兜底响应；仍保持契约形状与 requestId 回显。
pub fn internal_error(request: &CoachRequest) -> CoachResponse {
    failure_for_request(request, "internal_error", MSG_INTERNAL)
}

/// 查词命令的完整后端流程（`lib.rs` 的 `lookup_word_cmd` 调用）。
pub fn run_word_lookup(conn: &Connection, request: &WordLookupRequest) -> WordLookupResponse {
    run_lookup(conn, request, None, None)
}

/// 查词时数据库无法打开等内部状态错误时的兜底响应；仍回显 requestId。
pub fn lookup_internal_error(request: &WordLookupRequest) -> WordLookupResponse {
    lookup_failure(
        &truncate_chars(request.request_id.trim(), MAX_REQUEST_ID_CHARS),
        "internal_error",
        MSG_INTERNAL,
    )
}

fn lookup_failure(request_id: &str, code: &str, message: &str) -> WordLookupResponse {
    WordLookupResponse {
        ok: false,
        request_id: truncate_chars(request_id.trim(), MAX_REQUEST_ID_CHARS),
        word: None,
        error: Some(CoachError {
            code: code.to_string(),
            message: message.to_string(),
        }),
    }
}

/// 测试可注入 provider / secret；生产路径传 `None`，走真实配置与密钥库。
fn run_coach(
    conn: &Connection,
    request: &CoachRequest,
    provider_override: Option<&ProviderRow>,
    secret_override: Option<&str>,
) -> CoachResponse {
    let input = match validate_request(request) {
        Ok(input) => input,
        Err(response) => return response,
    };

    let (provider, secret) = match resolve_chat_access(conn, provider_override, secret_override) {
        Ok(access) => access,
        Err(ChatAccessError::Internal) => {
            return failure(&input.request_id, input.stage.as_str(), "internal_error", MSG_INTERNAL)
        }
        Err(ChatAccessError::NotConfigured) => {
            return failure(&input.request_id, input.stage.as_str(), "not_configured", MSG_NOT_CONFIGURED)
        }
    };

    let candidates = fetch_candidates(conn, &input.request_id, &input.selection_text);
    run_coach_loop(&input, &candidates, |prompt, timeout_ms| {
        provider::chat_completion(&provider, &secret, prompt, timeout_ms, None)
            .map(|response| response.content)
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChatAccessError {
    Internal,
    NotConfigured,
}

/// 解析当前 chat provider 与密钥；`run_coach` 与 `run_word_lookup` 共用同一条配置路径。
/// `provider_override` / `secret_override` 仅供测试注入；生产路径传 `None`。
fn resolve_chat_access(
    conn: &Connection,
    provider_override: Option<&ProviderRow>,
    secret_override: Option<&str>,
) -> Result<(ProviderRow, String), ChatAccessError> {
    let provider: Option<ProviderRow> = match provider_override {
        Some(provider) => Some(provider.clone()),
        None => match credentials::get_provider(conn, "chat") {
            Ok(provider) => provider,
            Err(_) => return Err(ChatAccessError::Internal),
        },
    };
    let Some(provider) = provider else {
        return Err(ChatAccessError::NotConfigured);
    };

    let secret: Option<String> = match secret_override {
        Some(secret) => {
            let secret = secret.trim();
            if secret.is_empty() {
                None
            } else {
                Some(secret.to_string())
            }
        }
        None => match provider
            .key_ref
            .as_deref()
            .map(str::trim)
            .filter(|key_ref| !key_ref.is_empty())
        {
            Some(key_ref) => provider::read_provider_secret(key_ref).ok().flatten(),
            None => None,
        },
    };
    let Some(secret) = secret.filter(|secret| !secret.trim().is_empty()) else {
        return Err(ChatAccessError::NotConfigured);
    };
    Ok((provider, secret))
}

fn failure(request_id: &str, stage: &str, code: &str, message: &str) -> CoachResponse {
    CoachResponse {
        ok: false,
        request_id: truncate_chars(request_id.trim(), MAX_REQUEST_ID_CHARS),
        stage: stage.to_string(),
        words: Vec::new(),
        sentence: None,
        error: Some(CoachError {
            code: code.to_string(),
            message: message.to_string(),
        }),
    }
}

fn failure_for_request(request: &CoachRequest, code: &str, message: &str) -> CoachResponse {
    failure(
        &truncate_chars(request.request_id.trim(), MAX_REQUEST_ID_CHARS),
        &echo_stage(&request.stage),
        code,
        message,
    )
}

fn success_words(request_id: &str, words: Vec<CoachWord>) -> CoachResponse {
    CoachResponse {
        ok: true,
        request_id: request_id.to_string(),
        stage: Stage::Words.as_str().to_string(),
        words,
        sentence: None,
        error: None,
    }
}

fn success_sentence(request_id: &str, sentence: CoachSentence) -> CoachResponse {
    CoachResponse {
        ok: true,
        request_id: request_id.to_string(),
        stage: Stage::Sentence.as_str().to_string(),
        words: Vec::new(),
        sentence: Some(sentence),
        error: None,
    }
}

// ------------------------------- request validation -------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    Words,
    Sentence,
}

impl Stage {
    fn as_str(self) -> &'static str {
        match self {
            Stage::Words => "words",
            Stage::Sentence => "sentence",
        }
    }
}

#[derive(Debug, Clone)]
struct ValidatedInput {
    request_id: String,
    stage: Stage,
    selection_text: String,
    neighbor_context: Option<String>,
}

fn echo_stage(stage: &str) -> String {
    match stage.trim().to_ascii_lowercase().as_str() {
        "words" => "words".to_string(),
        "sentence" => "sentence".to_string(),
        other => truncate_chars(other, 20),
    }
}

fn validate_request(request: &CoachRequest) -> Result<ValidatedInput, CoachResponse> {
    let request_id = request.request_id.trim();
    let stage_raw = request.stage.trim();
    let stage = match stage_raw.to_ascii_lowercase().as_str() {
        "words" => Stage::Words,
        "sentence" => Stage::Sentence,
        _ => {
            let message = if stage_raw.is_empty() {
                "缺少 stage 参数（应为 words 或 sentence）。".to_string()
            } else {
                format!(
                    "不支持的 stage：{}（应为 words 或 sentence）。",
                    snippet(stage_raw, 24)
                )
            };
            return Err(failure(request_id, &echo_stage(stage_raw), "invalid_request", &message));
        }
    };

    let id_len = request_id.chars().count();
    if !(MIN_REQUEST_ID_CHARS..=MAX_REQUEST_ID_CHARS).contains(&id_len) {
        return Err(failure(
            request_id,
            stage.as_str(),
            "invalid_request",
            "requestId 长度需为 8–80 个字符。",
        ));
    }

    let selection = request.selection_text.trim();
    if selection.is_empty() {
        return Err(failure(
            request_id,
            stage.as_str(),
            "invalid_request",
            MSG_SELECTION_REQUIRED,
        ));
    }
    if selection.chars().count() > MAX_SELECTION_CHARS {
        return Err(failure(
            request_id,
            stage.as_str(),
            "invalid_request",
            MSG_SELECTION_TOO_LONG,
        ));
    }

    let neighbor_context = request
        .neighbor_context
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| truncate_chars(text, MAX_NEIGHBOR_CHARS));

    Ok(ValidatedInput {
        request_id: request_id.to_string(),
        stage,
        selection_text: selection.to_string(),
        neighbor_context,
    })
}

// ------------------------------- retrieval (hidden guidance) -------------------------------

/// 整句检索命中不足这个数时，用关键词兜底补齐到 `MAX_CANDIDATES`。
const MIN_PRIMARY_CANDIDATES: usize = 3;
/// 关键词兜底最多查询的实词数：即使选区很长，也只多打二十几次本地 FTS。
const MAX_FALLBACK_TOKENS: usize = 24;
/// 只用于关键词兜底的英语功能词表（保留 however / although / results / study 等写作信号词）。
const FALLBACK_STOPWORDS: &[&str] = &[
    "a", "an", "the", "and", "or", "but", "if", "when", "while", "which", "who", "whom",
    "whose", "what", "where", "why", "how", "of", "to", "in", "on", "for", "with", "by", "from",
    "as", "at", "into", "about", "than", "then", "that", "this", "these", "those", "there",
    "here", "such", "more", "most", "less", "least", "very", "much", "many", "some", "any",
    "all", "each", "every", "other", "others", "same", "so", "up", "out", "over", "under",
    "between", "among", "within", "without", "per", "via", "is", "are", "was", "were", "be",
    "been", "being", "am", "do", "does", "did", "done", "have", "has", "had", "can", "could",
    "may", "might", "must", "shall", "should", "will", "would", "also", "not", "no", "nor",
    "only", "own", "too", "its", "it", "they", "their", "them", "we", "our", "us", "you",
    "your", "he", "his", "him", "she", "her", "hers", "i", "me", "my", "et", "al", "eg", "ie",
    "vs", "etc",
];

/// 把一段英文切成小写实词：只保留 ASCII 字母数字串，去停用词/纯数字/过短词，按出现顺序去重。
/// 用于关键词兜底；不参与模型输出校验，也不改变任何用户可见文本。
fn fallback_tokens(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let flush = |current: &mut String, tokens: &mut Vec<String>| {
        if current.is_empty() {
            return;
        }
        let token = std::mem::take(current);
        let usable = token.len() >= 3
            && token.len() <= 32
            && !token.bytes().all(|b| b.is_ascii_digit())
            && !FALLBACK_STOPWORDS.contains(&token.as_str())
            && !tokens.iter().any(|existing| existing == &token);
        if usable {
            tokens.push(token);
        }
    };
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            current.push(ch.to_ascii_lowercase());
        } else {
            flush(&mut current, &mut tokens);
        }
    }
    flush(&mut current, &mut tokens);
    tokens
}

/// `reference::retrieve` 对 request_id 的长度校验按字节算（8..=80），而划词请求按字符校验。
/// 正常 ASCII requestId 原样透传；极少数非 ASCII 且字节超限时，用其哈希派生一个合法内部 ID。
fn retrieval_request_id(request_id: &str) -> String {
    if request_id.len() >= 8 && request_id.len() <= 80 {
        return request_id.to_string();
    }
    let digest = reference::sha256_hex(request_id.as_bytes());
    format!("coach-kb-{}", &digest[..16])
}

/// 走与 reading_parse 相同的 `reference::retrieve` 管线；失败一律视为“没有候选”。
fn retrieve_candidates(
    conn: &Connection,
    request_id: &str,
    query: &str,
    limit: usize,
) -> Option<(usize, Vec<Candidate>)> {
    let request = RetrievalRequest {
        request_id: request_id.to_string(),
        query: query.to_string(),
        filters: QueryFilters::default(),
        prompt_version: PROMPT_VERSION.to_string(),
        limit,
    };
    reference::retrieve(conn, &request)
        .ok()
        .map(|result| (result.total_before_limit, result.candidates))
}

fn candidate_key(candidate: &Candidate) -> String {
    let quote_key = normalize_key(&candidate.quote);
    if quote_key.is_empty() {
        candidate.reference_id.trim().to_string()
    } else {
        quote_key
    }
}

fn push_candidate(picked: &mut Vec<Candidate>, seen: &mut HashSet<String>, candidate: Candidate) -> bool {
    let key = candidate_key(&candidate);
    if key.is_empty() || !seen.insert(key) {
        return false;
    }
    picked.push(candidate);
    true
}

/// 检索写作知识候选；查询失败、空库或未命中都只是“没有隐性提示”，绝不影响讲解本身。
///
/// 1) 先用整句（与 reading_parse 相同口径）调用 `reference::retrieve`。内置 FTS 把查询切成
///    英文 token 后全部以 AND 连接，只有选区与某条内置例句逐词高度重合时才会命中；真实
///    选区通常是一整句，所以这一步经常为空，但一旦命中就是相关性最高的候选。
/// 2) 命中不足 3 条时做关键词兜底：从选区提取实词，逐个走同一条 `reference::retrieve`
///    管线（单 token 查询等价于宽召回），再按「与选区重合实词的稀有度加权分」重排、去重、
///    补齐到最多 5 条。不新增检索入口、不绕过 reference 模块、不向模型暴露任何候选元数据。
fn fetch_candidates(conn: &Connection, request_id: &str, selection_text: &str) -> Vec<Candidate> {
    let kb_request_id = retrieval_request_id(request_id);
    let mut picked: Vec<Candidate> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Some((_, candidates)) = retrieve_candidates(conn, &kb_request_id, selection_text, MAX_CANDIDATES) {
        for candidate in candidates {
            push_candidate(&mut picked, &mut seen, candidate);
        }
    }
    if picked.len() >= MIN_PRIMARY_CANDIDATES {
        return picked;
    }

    let selection_tokens: Vec<String> = fallback_tokens(selection_text)
        .into_iter()
        .take(MAX_FALLBACK_TOKENS)
        .collect();
    if selection_tokens.is_empty() {
        return picked;
    }

    // token → 命中总量（SQL 侧按 30 截断），作为「该词在知识库里的稀有度」的近似。
    let mut token_total: HashMap<String, f64> = HashMap::new();
    let mut pool: Vec<Candidate> = Vec::new();
    for token in &selection_tokens {
        let Some((total, candidates)) = retrieve_candidates(conn, &kb_request_id, token, MAX_CANDIDATES) else {
            continue;
        };
        if total == 0 || candidates.is_empty() {
            continue;
        }
        token_total.insert(token.clone(), total as f64);
        for candidate in candidates {
            if !seen.contains(&candidate_key(&candidate)) {
                pool.push(candidate);
            }
        }
    }
    if pool.is_empty() {
        return picked;
    }

    let selection_set: HashSet<String> = selection_tokens.iter().cloned().collect();
    let mut scored: Vec<(f64, Candidate)> = pool
        .into_iter()
        .map(|candidate| {
            let quote_tokens: HashSet<String> = fallback_tokens(&candidate.quote).into_iter().collect();
            let mut score = 0.0_f64;
            for token in &quote_tokens {
                if selection_set.contains(token) {
                    let total = token_total.get(token).copied().unwrap_or(30.0);
                    score += 1.0 / total.max(1.0);
                }
            }
            (score, candidate)
        })
        .collect();
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    for (_, candidate) in scored {
        if picked.len() >= MAX_CANDIDATES {
            break;
        }
        push_candidate(&mut picked, &mut seen, candidate);
    }
    picked
}

#[derive(Debug, Clone)]
struct Guidance {
    quote: String,
    move_label: Option<&'static str>,
    applicability: Option<String>,
    expression: Option<String>,
    wording: Option<String>,
}

/// move_code → 中文写作动作标签。未知代码不展示（不把内部代码喂给模型）。
fn move_label(code: &str) -> Option<&'static str> {
    match code.trim().to_ascii_uppercase().as_str() {
        "B1" => Some("背景与语境"),
        "B2" => Some("研究空白"),
        "B3" => Some("目的与假设"),
        "M1" => Some("研究设计"),
        "M2" => Some("分析方法"),
        "R1" => Some("主要结果"),
        "R2" => Some("次要结果"),
        "D1" => Some("主要解释"),
        "D2" => Some("与已有研究比较"),
        "D3" => Some("局限性"),
        "D4" => Some("启示与意义"),
        "T1" => Some("过渡与总结"),
        _ => None,
    }
}

/// 从候选里提取可作隐性提示的部分：只保留 quote、中文适用情境、写作动作与
/// analysis_json 里的 wording/expression 提示。architecture/template 等整段结构描述、
/// 以及所有 ID / 来源 / 许可信息一律不进入 prompt。
fn guidance_from_candidate(candidate: &Candidate) -> Option<Guidance> {
    let quote = clean_inline(&candidate.quote);
    if quote.is_empty() {
        return None;
    }
    let analysis = candidate
        .analysis_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let field = |key: &str| -> Option<String> {
        analysis
            .as_ref()
            .and_then(|value| value.get(key))
            .and_then(Value::as_str)
            .map(clean_inline)
            .filter(|text| !text.is_empty())
            .map(|text| truncate_chars(&text, MAX_GUIDANCE_FIELD_CHARS))
    };
    let applicability = candidate
        .applicability
        .as_deref()
        .map(clean_inline)
        .filter(|text| !text.is_empty())
        .map(|text| truncate_chars(&text, MAX_GUIDANCE_FIELD_CHARS));
    Some(Guidance {
        quote: truncate_chars(&quote, MAX_GUIDANCE_QUOTE_CHARS),
        move_label: candidate.move_code.as_deref().and_then(move_label),
        applicability,
        expression: field("expression"),
        wording: field("wording"),
    })
}

fn guidance_list(candidates: &[Candidate]) -> Vec<Guidance> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<Guidance> = Vec::new();
    for candidate in candidates {
        if out.len() >= MAX_CANDIDATES {
            break;
        }
        let Some(item) = guidance_from_candidate(candidate) else {
            continue;
        };
        let key = normalize_key(&item.quote);
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        out.push(item);
    }
    out
}

// ------------------------------- prompt building -------------------------------

const PERSONA: &str =
    "你是一位耐心、精确的英文学术阅读教练，用简体中文为中文读者讲解英文论文选段。";

const HIDDEN_GUIDANCE_INTRO: &str = "【内部写作参考｜仅供你私下借鉴，绝不出现在回答中】\n下面是从写作知识库检索到的同类型英文例句，只作为隐性提示，帮助你把握这类表达的讲解角度。请借鉴其写法与讲解思路，但不要照搬，更不要在回答里提到“知识库、参考、候选、例句、来源、编号、引用、许可”等任何字样，也不要输出文献标题、作者或出处。";

const HIDDEN_GUIDANCE_OUTRO: &str = "再次提醒：以上参考只是内部提示。回答中绝不要提及它们或知识库的存在，也不要照抄整句英文例句；直接讲解用户选中的选文。";

fn words_task() -> String {
    [
        "【本次任务：词汇讲解（stage = words）】".to_string(),
        format!("从选文里挑出 {MIN_WORDS}–{MAX_WORDS} 个真正会妨碍理解的难词、固定搭配或学术短语，并结合上下文用简短中文说明它在这句话里的意思。"),
        "- term 必须是选文中逐字出现的词或短语（仅可忽略大小写、全半角与空白差异），不要改词形，也不要挑选取文里没有的词。".to_string(),
        "- 跳过基础词汇（如 study、result、cell、important、show 等）、人名地名、数字和无需解释的常识词。".to_string(),
        format!("- meaning 用简短中文（不超过 {MAX_WORD_MEANING_CHARS} 字）说明它在此处的含义，可带一点上下文；不要写英文释义、音标、词源或“为什么难”。"),
        "- 按对理解的重要程度排序；如果选文没有需要解释的词，返回空数组 words: []。".to_string(),
    ]
    .join("\n")
}

fn sentence_task() -> String {
    [
        "【本次任务：句子讲解（stage = sentence）】".to_string(),
        "请围绕选文中的关键句，用简体中文给出五部分内容：".to_string(),
        format!("1. translation：用 1–2 句准确、通顺的中文完整译出原句的意思，不超过 {MAX_SENTENCE_TRANSLATION_CHARS} 字；保留原句的逻辑关系与限定（如 although、only、may 等），只做忠实的翻译，不加讲解、不扩写、不写写作分析。"),
        format!("2. meaning：用 1–3 句平实的中文讲解这句话在做什么、表达什么意思；是解析而非逐字翻译（不要照抄 translation），也不是整段或全文摘要，不超过 {MAX_SENTENCE_MEANING_CHARS} 字。"),
        format!("3. structure：把这句话拆成 {MIN_PARTS}–{MAX_PARTS} 个成分。每项包含 part（如 让步状语、主干、条件、定语、对比、结论 等）、text（选文中的原文片段，必须逐字摘录，可合并空白）、note（{MAX_PART_NOTE_CHARS} 字以内中文，说明这个成分的语法或逻辑作用）。"),
        format!("4. writing：提炼这句话值得迁移的学术写作动作。label 用 {MIN_WRITING_LABEL_CHARS}–{MAX_WRITING_LABEL_CHARS} 个中文字概括（如 提出研究空白、说明研究方法、报告主要发现、限定结论范围）；points 给 1–{MAX_WRITING_POINTS} 条中文要点，每条不超过 {MAX_WRITING_POINT_CHARS} 字，说明作者如何组织信息（例如先让步后转折、如何限定语气、如何引出空白），以及可以怎样迁移到自己的写作里。"),
        format!("5. tags：给 1–4 个简短的中文写作场景标签（每个不超过 {MAX_SENTENCE_TAG_CHARS} 字），点明这句话的写作功能，如 提出研究空白、定义概念、综述研究、说明方法、报告结果、解释机制、限定结论、对比转折、启示意义 等；按贴合程度排序，没有合适的可为空数组。"),
        "如果选中的是一整段，请聚焦其中最核心的一两句来讲解和翻译，并在 meaning 开头点明这一段的作用。".to_string(),
        "只讲解选文中的内容；不要编造文中没有的数据、结论或引用，也不要替用户写整段英文。".to_string(),
    ]
    .join("\n")
}

fn output_format(stage: Stage) -> String {
    let schema = match stage {
        Stage::Words => {
            r#"{"words":[{"term":"选文中的原文词或短语","meaning":"中文释义"}]}"#
        }
        Stage::Sentence => {
            r#"{"translation":"原句的准确中文意思","meaning":"中文解析","structure":[{"part":"成分名","text":"选文中的原文片段","note":"中文说明"}],"writing":{"label":"写作动作","points":["中文要点"]},"tags":["写作场景标签"]}"#
        }
    };
    format!("【输出格式】\n只输出一个 JSON 对象，不要输出 Markdown 代码块、前后解释或额外文字。\n{schema}")
}

fn build_hidden_guidance(candidates: &[Candidate]) -> String {
    let guidance = guidance_list(candidates);
    if guidance.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    out.push_str(HIDDEN_GUIDANCE_INTRO);
    for (index, item) in guidance.iter().enumerate() {
        out.push_str(&format!("\n\n〈参考 {}〉", index + 1));
        if let Some(label) = item.move_label {
            out.push_str(&format!("\n写作动作：{label}"));
        }
        if let Some(value) = item.applicability.as_deref() {
            out.push_str(&format!("\n适用情境：{value}"));
        }
        out.push_str(&format!("\n参考例句：{}", item.quote));
        if let Some(value) = item.expression.as_deref() {
            out.push_str(&format!("\n句式提示：{value}"));
        }
        if let Some(value) = item.wording.as_deref() {
            out.push_str(&format!("\n措辞提示：{value}"));
        }
    }
    out.push_str("\n\n");
    out.push_str(HIDDEN_GUIDANCE_OUTRO);
    out
}

fn build_coach_prompt(
    stage: Stage,
    selection_text: &str,
    neighbor_context: Option<&str>,
    candidates: &[Candidate],
) -> String {
    let task = match stage {
        Stage::Words => words_task(),
        Stage::Sentence => sentence_task(),
    };
    let mut prompt = String::new();
    prompt.push_str(PERSONA);
    prompt.push_str("\n\n");
    prompt.push_str(&task);
    prompt.push_str("\n\n【待讲解选文】\n<selection>\n");
    prompt.push_str(selection_text.trim());
    prompt.push_str("\n</selection>");
    if let Some(context) = neighbor_context.map(str::trim).filter(|text| !text.is_empty()) {
        prompt.push_str("\n\n【相邻上下文（只帮助理解，不在本次讲解范围内）】\n<context>\n");
        prompt.push_str(context);
        prompt.push_str("\n</context>");
    }
    let guidance = build_hidden_guidance(candidates);
    if !guidance.is_empty() {
        prompt.push_str("\n\n");
        prompt.push_str(&guidance);
    }
    prompt.push_str("\n\n");
    prompt.push_str(&output_format(stage));
    prompt
}

// ------------------------------- JSON extraction -------------------------------

fn find_json_object_end(input: &str, start: usize) -> Option<usize> {
    let bytes = input.as_bytes();
    let mut depth: i64 = 0;
    let mut in_string = false;
    let mut escaped = false;
    for (offset, &byte) in bytes[start..].iter().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth <= 0 {
                    return Some(start + offset);
                }
            }
            _ => {}
        }
    }
    None
}

/// 从模型文本里提取第一个合法 JSON 对象：容忍 Markdown 围栏、前后解释文字、
/// 对象字符串里的花括号，以及首部 BOM。
fn extract_json_value(content: &str) -> Result<Value, String> {
    let cleaned = content.trim_start_matches('\u{feff}').trim();
    if cleaned.is_empty() {
        return Err("模型返回为空。".to_string());
    }
    if let Ok(value) = serde_json::from_str::<Value>(cleaned) {
        if value.is_object() {
            return Ok(value);
        }
    }
    let mut search_from = 0usize;
    while let Some(relative) = cleaned[search_from..].find('{') {
        let start = search_from + relative;
        let Some(end) = find_json_object_end(cleaned, start) else {
            // 前面出现未闭合的花括号（例如正文里写了个 “{”）时，继续尝试后面的对象。
            search_from = start + 1;
            continue;
        };
        if let Ok(value) = serde_json::from_str::<Value>(&cleaned[start..=end]) {
            if value.is_object() {
                return Ok(value);
            }
        }
        search_from = start + 1;
    }
    Err("没有找到合法的 JSON 对象。".to_string())
}

// ------------------------------- text helpers -------------------------------

fn char_count(text: &str) -> usize {
    text.chars().count()
}

/// 截断到最多 `max_chars` 个字符；发生截断时末尾补一个省略号（仍计入上限）。
fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if char_count(text) <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

/// 折叠连续空白（含换行）为单个空格并去掉首尾空白，用于中文说明和回显。
fn clean_inline(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 用于反馈给模型的错误摘录：压成一行并限制长度。
fn snippet(text: &str, max_chars: usize) -> String {
    truncate_chars(&clean_inline(text), max_chars)
}

/// 归一化比较键：NFKC + 折叠空白 + 小写。用于 term/text 是否出自选文的判定。
fn normalize_key(text: &str) -> String {
    reference::normalize_compare(text).to_lowercase()
}

fn appears_in_selection(text: &str, selection: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    let key = normalize_key(text);
    !key.is_empty() && normalize_key(selection).contains(&key)
}

/// 把模型给出的 term 对齐到选文原文。
///
/// 1. 原文逐字包含（最常见）；
/// 2. 去掉模型可能加的引号/书名号/标点后再逐字匹配；
/// 3. 容错：忽略大小写、全半角与空白差异后再匹配。
/// 返回实际写入响应的 term（尽量是选文里能找到的干净原文）。
fn matched_verbatim(term: &str, selection: &str) -> Option<String> {
    let trimmed = term.trim();
    if trimmed.is_empty() {
        return None;
    }
    if selection.contains(trimmed) {
        return Some(trimmed.to_string());
    }
    let cleaned = trimmed.trim_matches(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '`' | '“' | '”' | '‘' | '’' | '「' | '」' | '《' | '》' | '(' | ')' | '（' | '）' | '.' | ',' | ';' | ':' | '，' | '。' | '；' | '：'
            )
    });
    if !cleaned.is_empty() && selection.contains(cleaned) {
        return Some(cleaned.to_string());
    }
    let selection_key = normalize_key(selection);
    for candidate in [trimmed, cleaned] {
        if candidate.is_empty() {
            continue;
        }
        let key = normalize_key(candidate);
        if !key.is_empty() && selection_key.contains(&key) {
            return Some(candidate.to_string());
        }
    }
    None
}

// ------------------------------- output validation -------------------------------

fn validate_word(value: &Value, selection: &str) -> Result<CoachWord, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "每个词条必须是包含 term 与 meaning 的对象".to_string())?;
    let term_raw = obj.get("term").and_then(Value::as_str).unwrap_or("").trim();
    if term_raw.is_empty() {
        return Err("term 为空".to_string());
    }
    let term = matched_verbatim(term_raw, selection).ok_or_else(|| {
        format!(
            "term 必须是选文中的原文片段，实际为「{}」",
            snippet(term_raw, 40)
        )
    })?;
    let term_len = char_count(&term);
    if term_len > MAX_WORD_TERM_CHARS {
        return Err(format!(
            "term 过长（{term_len} 字，上限 {MAX_WORD_TERM_CHARS}）"
        ));
    }
    let meaning_raw = obj.get("meaning").and_then(Value::as_str).unwrap_or("");
    let meaning = clean_inline(meaning_raw);
    if meaning.is_empty() {
        return Err(format!(
            "meaning 为空（term「{}」）",
            snippet(&term, 30)
        ));
    }
    let meaning_len = char_count(&meaning);
    if meaning_len > MAX_WORD_MEANING_CHARS {
        return Err(format!(
            "meaning 过长（{meaning_len} 字，上限 {MAX_WORD_MEANING_CHARS}，term「{}」）",
            snippet(&term, 30)
        ));
    }
    Ok(CoachWord { term, meaning })
}

/// 校验词汇结果：逐项过滤无效词条（重复项只保留第一个），最多 `MAX_WORDS` 个；
/// 只有“没有任何有效词条且存在无效词条”才判为失败（触发重试）。
/// `words: []` 本身合法（选文没有需要解释的难词）。
fn validate_words(value: &Value, selection: &str) -> Result<Vec<CoachWord>, Vec<String>> {
    let obj = value
        .as_object()
        .ok_or_else(|| vec!["JSON 顶层必须是对象".to_string()])?;
    let items = obj
        .get("words")
        .and_then(Value::as_array)
        .ok_or_else(|| vec!["缺少 words 数组（格式应为 {\"words\":[...]}）".to_string()])?;
    let mut words: Vec<CoachWord> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut errors: Vec<String> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        if words.len() >= MAX_WORDS {
            break;
        }
        match validate_word(item, selection) {
            Ok(word) => {
                let key = normalize_key(&word.term);
                if seen.insert(key) {
                    words.push(word);
                }
            }
            Err(error) => errors.push(format!("words[{index}] 无效：{error}")),
        }
    }
    if words.is_empty() && !errors.is_empty() {
        return Err(errors);
    }
    Ok(words)
}

fn validate_part(value: &Value, selection: &str) -> Result<CoachPart, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "每个结构项必须是包含 part、text、note 的对象".to_string())?;
    let part = clean_inline(obj.get("part").and_then(Value::as_str).unwrap_or(""));
    if part.is_empty() {
        return Err("part 为空".to_string());
    }
    let part_len = char_count(&part);
    if part_len > MAX_PART_CHARS {
        return Err(format!(
            "part 过长（{part_len} 字，上限 {MAX_PART_CHARS}）"
        ));
    }
    let text_raw = obj.get("text").and_then(Value::as_str).unwrap_or("").trim();
    if text_raw.is_empty() {
        return Err("text 为空".to_string());
    }
    if !text_raw.chars().any(|c| c.is_alphanumeric()) {
        return Err("text 必须包含实际文字".to_string());
    }
    if !appears_in_selection(text_raw, selection) {
        return Err(format!(
            "text 必须能在选文中逐字找到（不能改写、省略或加省略号），实际为「{}」",
            snippet(text_raw, 40)
        ));
    }
    let text = clean_inline(text_raw);
    let note = clean_inline(obj.get("note").and_then(Value::as_str).unwrap_or(""));
    if note.is_empty() {
        return Err(format!("note 为空（text「{}」）", snippet(&text, 24)));
    }
    let note_len = char_count(&note);
    if note_len > MAX_PART_NOTE_CHARS {
        return Err(format!(
            "note 过长（{note_len} 字，上限 {MAX_PART_NOTE_CHARS}，text「{}」）",
            snippet(&text, 24)
        ));
    }
    Ok(CoachPart { part, text, note })
}

/// 校验句子讲解：translation（原句准确译文，≤240 字）与 meaning（解析，≤260 字）
/// 必填；structure 过滤不在选文里的 text、note 过长等无效项后需保留 1–5 项；
/// writing.label 非空且 ≤10 字，points 过滤空项/超长项后需保留 1–3 条；
/// tags 可选并清洗。任何硬性条件不满足都返回错误列表（触发重试）。
fn validate_sentence(value: &Value, selection: &str) -> Result<CoachSentence, Vec<String>> {
    let obj = value
        .as_object()
        .ok_or_else(|| vec!["JSON 顶层必须是对象".to_string()])?;
    let mut errors: Vec<String> = Vec::new();

    let translation = clean_inline(obj.get("translation").and_then(Value::as_str).unwrap_or(""));
    if translation.is_empty() {
        errors.push("translation 为空".to_string());
    } else if char_count(&translation) > MAX_SENTENCE_TRANSLATION_CHARS {
        errors.push(format!(
            "translation 过长（{} 字，上限 {MAX_SENTENCE_TRANSLATION_CHARS}）",
            char_count(&translation)
        ));
    }

    let meaning = clean_inline(obj.get("meaning").and_then(Value::as_str).unwrap_or(""));
    if meaning.is_empty() {
        errors.push("meaning 为空".to_string());
    } else if char_count(&meaning) > MAX_SENTENCE_MEANING_CHARS {
        errors.push(format!(
            "meaning 过长（{} 字，上限 {MAX_SENTENCE_MEANING_CHARS}）",
            char_count(&meaning)
        ));
    }

    let mut structure: Vec<CoachPart> = Vec::new();
    match obj.get("structure") {
        Some(Value::Array(items)) => {
            let mut part_errors: Vec<String> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            for (index, item) in items.iter().enumerate() {
                if structure.len() >= MAX_PARTS {
                    break;
                }
                match validate_part(item, selection) {
                    Ok(part) => {
                        let key = format!(
                            "{}|{}",
                            normalize_key(&part.part),
                            normalize_key(&part.text)
                        );
                        if seen.insert(key) {
                            structure.push(part);
                        }
                    }
                    Err(error) => part_errors.push(format!("structure[{index}] 无效：{error}")),
                }
            }
            if structure.is_empty() {
                if part_errors.is_empty() {
                    errors.push("structure 至少需要 1 个有效成分".to_string());
                } else {
                    errors.extend(part_errors);
                }
            }
        }
        Some(_) => errors.push("structure 必须是数组".to_string()),
        None => errors.push("缺少 structure 数组".to_string()),
    }

    let mut label = String::new();
    let mut points: Vec<String> = Vec::new();
    match obj.get("writing").and_then(Value::as_object) {
        Some(writing) => {
            label = clean_inline(writing.get("label").and_then(Value::as_str).unwrap_or(""));
            if label.is_empty() {
                errors.push("writing.label 为空".to_string());
            } else if char_count(&label) > MAX_WRITING_LABEL_CHARS {
                errors.push(format!(
                    "writing.label 过长（{} 字，上限 {MAX_WRITING_LABEL_CHARS}）",
                    char_count(&label)
                ));
            }
            match writing.get("points") {
                Some(Value::Array(raw_points)) => {
                    for raw in raw_points {
                        if points.len() >= MAX_WRITING_POINTS {
                            break;
                        }
                        let point = clean_inline(raw.as_str().unwrap_or(""));
                        if point.is_empty() || char_count(&point) > MAX_WRITING_POINT_CHARS {
                            continue;
                        }
                        points.push(point);
                    }
                    if points.is_empty() {
                        errors.push(format!(
                            "writing.points 至少需要 1 条有效要点（每条不超过 {MAX_WRITING_POINT_CHARS} 字）"
                        ));
                    }
                }
                Some(_) => errors.push("writing.points 必须是字符串数组".to_string()),
                None => errors.push("writing.points 必须是字符串数组".to_string()),
            }
        }
        None => errors.push("缺少 writing 对象".to_string()),
    }

    let mut tags: Vec<String> = Vec::new();
    match obj.get("tags") {
        None | Some(Value::Null) => {}
        Some(Value::Array(raw_tags)) => {
            let mut seen: HashSet<String> = HashSet::new();
            for raw in raw_tags {
                if tags.len() >= MAX_SENTENCE_TAGS {
                    break;
                }
                let tag = clean_inline(raw.as_str().unwrap_or(""));
                if tag.is_empty() || char_count(&tag) > MAX_SENTENCE_TAG_CHARS {
                    continue;
                }
                if seen.insert(normalize_key(&tag)) {
                    tags.push(tag);
                }
            }
        }
        Some(_) => errors.push("tags 必须是字符串数组".to_string()),
    }

    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(CoachSentence {
        translation,
        meaning,
        structure,
        writing: CoachWriting { label, points },
        tags,
    })
}

enum Validated {
    Words(Vec<CoachWord>),
    Sentence(CoachSentence),
}

fn parse_and_validate(stage: Stage, content: &str, selection: &str) -> Result<Validated, Vec<String>> {
    let value = extract_json_value(content).map_err(|error| vec![error])?;
    match stage {
        Stage::Words => validate_words(&value, selection).map(Validated::Words),
        Stage::Sentence => validate_sentence(&value, selection).map(Validated::Sentence),
    }
}

// ------------------------------- model call loop -------------------------------

fn map_provider_error(error: &ProviderError) -> (&'static str, &'static str) {
    match error.class.as_str() {
        "timeout" => ("timeout", MSG_NETWORK),
        "network_error" => ("network_error", MSG_NETWORK),
        "auth_error" => ("auth_error", MSG_AUTH),
        "rate_limited" => ("rate_limited", MSG_RATE_LIMITED),
        "not_found" => ("model_unavailable", MSG_MODEL_UNAVAILABLE),
        "cancelled" => ("cancelled", MSG_CANCELLED),
        _ => ("provider_error", MSG_PROVIDER),
    }
}

fn build_retry_prompt(base_prompt: &str, previous: &str, errors: &[String]) -> String {
    let mut out = String::new();
    out.push_str(base_prompt);
    out.push_str("\n\n【上一次输出未通过校验，请重写】\n上一次回答存在以下问题：\n");
    for error in errors.iter().take(8) {
        out.push_str("- ");
        out.push_str(error);
        out.push('\n');
    }
    out.push_str("上一次回答节选：\n<previous_response>\n");
    out.push_str(&truncate_chars(previous.trim(), MAX_PREVIOUS_RESPONSE_CHARS));
    out.push_str("\n</previous_response>\n");
    out.push_str("请严格按上面的 JSON 格式和字数限制重新输出完整答案；只输出一个 JSON 对象，不要解释，不要 Markdown 代码块。");
    out
}

/// 调模型 → 解析校验 → 失败时带具体反馈重试一次。
/// provider 的 timeout/network/auth/rate-limit 等错误不重试，直接映射为中文友好提示。
fn run_coach_loop<F>(input: &ValidatedInput, candidates: &[Candidate], mut call_model: F) -> CoachResponse
where
    F: FnMut(&str, u64) -> Result<String, ProviderError>,
{
    let timeout_ms = match input.stage {
        Stage::Words => WORDS_TIMEOUT_MS,
        Stage::Sentence => SENTENCE_TIMEOUT_MS,
    };
    let base_prompt = build_coach_prompt(
        input.stage,
        &input.selection_text,
        input.neighbor_context.as_deref(),
        candidates,
    );
    let mut prompt = base_prompt.clone();
    let mut attempt = 0usize;
    loop {
        match call_model(&prompt, timeout_ms) {
            Ok(content) => match parse_and_validate(input.stage, &content, &input.selection_text) {
                Ok(Validated::Words(words)) => return success_words(&input.request_id, words),
                Ok(Validated::Sentence(sentence)) => {
                    return success_sentence(&input.request_id, sentence)
                }
                Err(errors) => {
                    if attempt + 1 < MAX_MODEL_ATTEMPTS {
                        attempt += 1;
                        prompt = build_retry_prompt(&base_prompt, &content, &errors);
                        continue;
                    }
                    return failure(
                        &input.request_id,
                        input.stage.as_str(),
                        "invalid_output",
                        MSG_INVALID_OUTPUT,
                    );
                }
            },
            Err(error) => {
                let (code, message) = map_provider_error(&error);
                return failure(&input.request_id, input.stage.as_str(), code, message);
            }
        }
    }
}

// ------------------------------- word lookup -------------------------------

#[derive(Debug, Clone)]
struct ValidatedLookup {
    request_id: String,
    word: String,
    context: Option<String>,
}

fn validate_lookup_request(request: &WordLookupRequest) -> Result<ValidatedLookup, WordLookupResponse> {
    let request_id = request.request_id.trim();
    let id_len = request_id.chars().count();
    if !(MIN_REQUEST_ID_CHARS..=MAX_REQUEST_ID_CHARS).contains(&id_len) {
        return Err(lookup_failure(
            request_id,
            "invalid_request",
            "requestId 长度需为 8–80 个字符。",
        ));
    }

    let word = clean_inline(&request.word);
    if word.is_empty() {
        return Err(lookup_failure(request_id, "invalid_request", MSG_LOOKUP_WORD_REQUIRED));
    }
    if char_count(&word) > MAX_LOOKUP_WORD_CHARS {
        return Err(lookup_failure(request_id, "invalid_request", MSG_LOOKUP_WORD_TOO_LONG));
    }

    let context = clean_inline(&request.context);
    if char_count(&context) > MAX_LOOKUP_CONTEXT_CHARS {
        return Err(lookup_failure(
            request_id,
            "invalid_request",
            MSG_LOOKUP_CONTEXT_TOO_LONG,
        ));
    }
    let context = if context.is_empty() { None } else { Some(context) };

    Ok(ValidatedLookup {
        request_id: request_id.to_string(),
        word,
        context,
    })
}

const LOOKUP_TASK: &str = "【本次任务：查词（lookup）】\n用户在读英文论文时选中了一个词或短语，请用简体中文解释它在上下文中的准确意思：\n- term：必须原样回显用户选中的词或短语，不要改写、翻译、增删词形或扩写。\n- meaning：用 1–2 句清楚、简洁的中文（不超过 120 字）说明它在这句话里的意思；如果提供了上下文，要结合上下文点出它在句中的具体含义。\n- 不要堆砌英文释义、音标、词源、派生词或例句；不要翻译整段上下文，也不要复述上下文。\n- 如果是常见词但在学术语境里有特殊用法，直接说明这里的意思。";

fn build_lookup_prompt(word: &str, context: Option<&str>) -> String {
    let mut prompt = String::new();
    prompt.push_str(PERSONA);
    prompt.push_str("\n\n");
    prompt.push_str(LOOKUP_TASK);
    prompt.push_str("\n\n【用户选中的词或短语】\n<word>\n");
    prompt.push_str(word);
    prompt.push_str("\n</word>");
    if let Some(context) = context.map(str::trim).filter(|text| !text.is_empty()) {
        prompt.push_str("\n\n【上下文（只帮助理解词义，不要翻译或复述整段）】\n<context>\n");
        prompt.push_str(context);
        prompt.push_str("\n</context>");
    }
    prompt.push_str("\n\n【输出格式】\n只输出一个 JSON 对象，不要输出 Markdown 代码块、前后解释或额外文字。\n{\"word\":{\"term\":\"用户选中的词或短语\",\"meaning\":\"中文释义\"}}");
    prompt
}

/// 去掉模型可能包在 term 外面的成对引号后再做回显比较。
fn strip_wrapping_quotes(text: &str) -> &str {
    let trimmed = text.trim();
    for (open, close) in [
        ('"', '"'),
        ('\'', '\''),
        ('“', '”'),
        ('‘', '’'),
        ('「', '」'),
        ('『', '』'),
    ] {
        if trimmed.starts_with(open)
            && trimmed.ends_with(close)
            && trimmed.chars().count() >= 2
            && trimmed.len() > open.len_utf8() + close.len_utf8()
        {
            return trimmed[open.len_utf8()..trimmed.len() - close.len_utf8()].trim();
        }
    }
    trimmed
}

/// 校验查词输出：word.term 必须原样回显用户选中的词/短语（仅容忍引号包裹与空白/全半角差异），
/// word.meaning 为简洁中文且不超过 120 字。
fn validate_lookup_word(value: &Value, requested_word: &str) -> Result<CoachWord, Vec<String>> {
    let obj = value
        .as_object()
        .ok_or_else(|| vec!["JSON 顶层必须是对象".to_string()])?;
    let mut errors: Vec<String> = Vec::new();
    let mut meaning = String::new();
    match obj.get("word") {
        Some(Value::Object(word_obj)) => {
            let term = clean_inline(word_obj.get("term").and_then(Value::as_str).unwrap_or(""));
            if term.is_empty() {
                errors.push("word.term 为空".to_string());
            } else if normalize_key(strip_wrapping_quotes(&term)) != normalize_key(requested_word) {
                errors.push(format!(
                    "word.term 必须原样回显用户选中的词或短语“{}”",
                    snippet(requested_word, 40)
                ));
            }
            meaning = clean_inline(word_obj.get("meaning").and_then(Value::as_str).unwrap_or(""));
            if meaning.is_empty() {
                errors.push("word.meaning 为空".to_string());
            } else if char_count(&meaning) > MAX_LOOKUP_MEANING_CHARS {
                errors.push(format!(
                    "word.meaning 过长（{} 字，上限 {MAX_LOOKUP_MEANING_CHARS}）",
                    char_count(&meaning)
                ));
            }
        }
        Some(_) => errors.push("word 必须是对象".to_string()),
        None => errors.push("缺少 word 对象".to_string()),
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    // term 永远回显用户选中的原文，避免模型改写词形。
    Ok(CoachWord {
        term: requested_word.to_string(),
        meaning,
    })
}

fn parse_and_validate_lookup(content: &str, requested_word: &str) -> Result<CoachWord, Vec<String>> {
    let value = extract_json_value(content).map_err(|error| vec![error])?;
    validate_lookup_word(&value, requested_word)
}

/// 查词：调模型 → 解析校验 → 失败时带具体反馈重试一次；provider 错误不重试。
fn run_lookup_loop<F>(input: &ValidatedLookup, mut call_model: F) -> WordLookupResponse
where
    F: FnMut(&str, u64) -> Result<String, ProviderError>,
{
    let base_prompt = build_lookup_prompt(&input.word, input.context.as_deref());
    let mut prompt = base_prompt.clone();
    let mut attempt = 0usize;
    loop {
        match call_model(&prompt, LOOKUP_TIMEOUT_MS) {
            Ok(content) => match parse_and_validate_lookup(&content, &input.word) {
                Ok(word) => {
                    return WordLookupResponse {
                        ok: true,
                        request_id: input.request_id.clone(),
                        word: Some(word),
                        error: None,
                    }
                }
                Err(errors) => {
                    if attempt + 1 < MAX_MODEL_ATTEMPTS {
                        attempt += 1;
                        prompt = build_retry_prompt(&base_prompt, &content, &errors);
                        continue;
                    }
                    return lookup_failure(
                        &input.request_id,
                        "invalid_output",
                        MSG_LOOKUP_INVALID_OUTPUT,
                    );
                }
            },
            Err(error) => {
                let (code, message) = map_provider_error(&error);
                return lookup_failure(&input.request_id, code, message);
            }
        }
    }
}

fn run_lookup(
    conn: &Connection,
    request: &WordLookupRequest,
    provider_override: Option<&ProviderRow>,
    secret_override: Option<&str>,
) -> WordLookupResponse {
    let input = match validate_lookup_request(request) {
        Ok(input) => input,
        Err(response) => return response,
    };
    let (provider, secret) = match resolve_chat_access(conn, provider_override, secret_override) {
        Ok(access) => access,
        Err(ChatAccessError::Internal) => {
            return lookup_failure(&input.request_id, "internal_error", MSG_INTERNAL)
        }
        Err(ChatAccessError::NotConfigured) => {
            return lookup_failure(&input.request_id, "not_configured", MSG_LOOKUP_NOT_CONFIGURED)
        }
    };
    run_lookup_loop(&input, |prompt, timeout_ms| {
        provider::chat_completion(&provider, &secret, prompt, timeout_ms, None)
            .map(|response| response.content)
    })
}

// =================================== tests ===================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use serde_json::json;
    use std::collections::HashSet;
    use std::path::PathBuf;

    const SELECTION: &str = "However, no published studies have examined whether co-prescription of opioids and benzodiazepines is associated with an increased risk of falls in older adults.";

    fn req(stage: &str, selection: &str) -> CoachRequest {
        CoachRequest {
            request_id: "coach-test-0001".to_string(),
            stage: stage.to_string(),
            selection_text: selection.to_string(),
            document_id: None,
            neighbor_context: None,
        }
    }

    fn sample_candidate() -> Candidate {
        Candidate {
            candidate_id: "cand-secret-001".to_string(),
            reference_id: "ref-secret-001".to_string(),
            quote: "However, no published studies have examined whether long-term co-prescription is associated with an increased risk of falls.".to_string(),
            source_title: "Secret Source Title".to_string(),
            attribution: Some("Secret Attribution".to_string()),
            license_id: Some("CC-BY-4.0".to_string()),
            move_code: Some("B2".to_string()),
            applicability: Some("适合写“临床合用常见但风险未知”的缺口。".to_string()),
            analysis_json: Some(
                json!({
                    "architecture": "位于 Introduction 末段，指出研究空白。",
                    "wording": "用 no published studies have examined 强调证据空白，用 associated with 保持关联口径。",
                    "expression": "可学“However, no published studies have examined whether ... is associated with ...”。",
                    "template": "However, no published studies have examined whether [X] is associated with [Y]."
                })
                .to_string(),
            ),
            ..Candidate::default()
        }
    }

    fn temp_db(tag: &str) -> (Connection, PathBuf) {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "rr_coach_{}_{}_{}.sqlite",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_file(&path);
        let (conn, _) = db::open_and_migrate(&path, &dir.join("rr_coach_backups")).unwrap();
        (conn, path)
    }

    fn keys_of(value: &Value) -> HashSet<String> {
        value
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<HashSet<_>>()
    }

    fn key_set(names: &[&str]) -> HashSet<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    fn valid_sentence_output() -> Value {
        json!({
            "translation": "尽管这种药被广泛处方，但尚无已发表研究检验它是否与跌倒风险升高相关。",
            "meaning": "这句话先让步承认该药被广泛处方，再用 no published studies have examined whether 指出研究空白：目前尚不清楚它是否与跌倒风险升高相关。",
            "structure": [
                {"part": "让步状语", "text": "Although the drug is widely prescribed", "note": "用 Although 引出让步，先承认广泛使用的事实。"},
                {"part": "主干", "text": "no published studies have examined whether it is associated with an increased risk of falls", "note": "主干用否定主语 no published studies 指出证据空白。"}
            ],
            "writing": {"label": "提出研究空白", "points": ["先让步后转折，突出证据缺口。", "用 associated with 而非 causes，限定为关联。"]},
            "tags": ["提出研究空白", "对比转折"],
            "extra": "ignored"
        })
    }

    fn valid_sentence_selection() -> &'static str {
        "Although the drug is widely prescribed, no published studies have examined whether it is associated with an increased risk of falls."
    }

    // ---------------------------- prompt building ----------------------------

    #[test]
    fn words_prompt_includes_selection_hidden_guidance_and_schema() {
        let candidate = sample_candidate();
        let prompt = build_coach_prompt(Stage::Words, SELECTION, None, &[candidate]);

        assert!(prompt.contains(SELECTION));
        assert!(prompt.contains("stage = words"));
        assert!(!prompt.contains("stage = sentence"));
        assert!(prompt.contains("<selection>\n"));
        assert!(prompt.contains("\n</selection>"));

        // 隐性提示只取中文适用情境、写作动作、句式/措辞提示与参考例句。
        assert!(prompt.contains("写作动作：研究空白"));
        assert!(prompt.contains("适用情境：适合写“临床合用常见但风险未知”的缺口。"));
        assert!(prompt.contains("措辞提示：用 no published studies have examined 强调证据空白"));
        assert!(prompt.contains("句式提示：可学“However, no published studies have examined whether ... is associated with ...”。"));
        assert!(prompt.contains("参考例句：However, no published studies have examined whether long-term co-prescription is associated with an increased risk of falls."));
        // 必须明确要求这些只是内部提示、不得提及。
        assert!(prompt.contains("绝不出现在回答中"));
        assert!(prompt.contains("绝不要提及"));
        assert!(prompt.contains("知识库"));

        // 任何可识别信息、整段 architecture 与模板都不应进入 prompt。
        assert!(!prompt.contains("cand-secret-001"));
        assert!(!prompt.contains("ref-secret-001"));
        assert!(!prompt.contains("Secret Source Title"));
        assert!(!prompt.contains("Secret Attribution"));
        assert!(!prompt.contains("CC-BY-4.0"));
        assert!(!prompt.contains("位于 Introduction 末段"));
        assert!(!prompt.contains("[X]"));
        assert!(!prompt.contains("candidate_id"));
        assert!(!prompt.contains("reference_id"));
        assert!(!prompt.contains("source_title"));
        assert!(!prompt.contains("analysis_json"));

        // 输出契约：只输出 JSON 对象，且是 words 的 schema。
        assert!(prompt.contains("【输出格式】"));
        assert!(prompt.contains("只输出一个 JSON 对象"));
        assert!(prompt.contains(r#""words":[{"term""#));
        assert!(prompt.contains(r#""term":"选文中的原文词或短语""#));
        assert!(!prompt.contains(r#""meaning":"中文解析""#));
        assert!(!prompt.contains(r#""translation""#));
        assert!(!prompt.contains("structure"));
        assert!(prompt.contains("不超过 60 字"));
    }

    #[test]
    fn sentence_prompt_includes_schema_limits_context_and_all_move_labels() {
        let labels = [
            ("B1", "背景与语境"),
            ("B2", "研究空白"),
            ("B3", "目的与假设"),
            ("M1", "研究设计"),
            ("M2", "分析方法"),
            ("R1", "主要结果"),
            ("R2", "次要结果"),
            ("D1", "主要解释"),
            ("D2", "与已有研究比较"),
            ("D3", "局限性"),
            ("D4", "启示与意义"),
            ("T1", "过渡与总结"),
        ];
        for (code, label) in labels {
            assert_eq!(move_label(code), Some(label), "move code {code}");
        }
        assert_eq!(move_label("b2"), Some("研究空白"));
        assert_eq!(move_label(" D3 "), Some("局限性"));
        assert_eq!(move_label("X9"), None);
        assert_eq!(move_label(""), None);

        let candidate = Candidate {
            quote: "Our study has limitations.".to_string(),
            move_code: Some("D3".to_string()),
            applicability: Some("适合写研究局限。".to_string()),
            analysis_json: Some(
                json!({
                    "wording": "用 Limitations ... include 句式先承认不足。",
                    "expression": "可学“Limitations of this study include ...” 的句式。"
                })
                .to_string(),
            ),
            ..Candidate::default()
        };
        let prompt = build_coach_prompt(
            Stage::Sentence,
            SELECTION,
            Some("  The design was cross-sectional.  "),
            &[candidate],
        );

        assert!(prompt.contains("stage = sentence"));
        assert!(!prompt.contains("stage = words"));
        assert!(prompt.contains("写作动作：局限性"));
        assert!(prompt.contains("适用情境：适合写研究局限。"));
        assert!(prompt.contains("措辞提示：用 Limitations ... include 句式先承认不足。"));
        assert!(prompt.contains("句式提示：可学“Limitations of this study include ...” 的句式。"));
        assert!(prompt.contains("参考例句：Our study has limitations."));

        // 相邻上下文会 trim 后放入 <context>，且提示只把它当理解辅助。
        assert!(prompt.contains("<context>\nThe design was cross-sectional.\n</context>"));
        assert!(prompt.contains("不在本次讲解范围内"));

        // sentence 输出契约与紧凑限制。
        assert!(prompt.contains(r#""translation":"原句的准确中文意思""#));
        assert!(prompt.contains(r#""meaning":"中文解析""#));
        assert!(prompt.contains(r#""structure":[{"part""#));
        assert!(prompt.contains(r#""writing":{"label""#));
        assert!(prompt.contains(r#""points":["中文要点"]"#));
        assert!(prompt.contains(r#""tags":["写作场景标签"]"#));
        assert!(prompt.contains("1. translation："));
        assert!(prompt.contains("2. meaning："));
        assert!(prompt.contains("5. tags："));
        assert!(prompt.contains("不超过 240 字"));
        assert!(prompt.contains("写作场景标签"));
        assert!(prompt.contains("不超过 260 字"));
        assert!(prompt.contains("60 字以内"));
        assert!(prompt.contains("每条不超过 80 字"));
        assert!(prompt.contains("1–3 条"));
        assert!(!prompt.contains(r#""words":[{"term""#));
    }

    #[test]
    fn prompt_handles_empty_malformed_duplicate_and_extra_candidates() {
        // 没有候选：不出现隐性提示段，但选文与任务照常。
        let plain = build_coach_prompt(Stage::Sentence, "Hello world.", None, &[]);
        assert!(plain.contains("Hello world."));
        assert!(!plain.contains("内部写作参考"));
        assert!(!plain.contains("〈参考 "));
        assert!(!plain.contains("<context>"));

        // 坏候选：空/无意义字段被忽略，仍可用 quote；未知 move_code 不展示。
        let bad = Candidate {
            quote: "Original quote.".to_string(),
            move_code: Some("ZZ".to_string()),
            applicability: Some("   ".to_string()),
            analysis_json: Some("{not json".to_string()),
            ..Candidate::default()
        };
        let prompt = build_coach_prompt(Stage::Words, "Original quote.", None, &[bad]);
        assert!(prompt.contains("参考例句：Original quote."));
        assert!(!prompt.contains("写作动作："));
        assert!(!prompt.contains("适用情境："));
        assert!(!prompt.contains("句式提示："));
        assert!(!prompt.contains("措辞提示："));
        assert!(!prompt.contains("{not json"));
        assert!(prompt.contains("〈参考 1〉"));

        // 重名 quote 只保留第一条；空 quote 跳过。
        let dup = Candidate {
            quote: "Original quote.".to_string(),
            applicability: Some("第一次出现的说明。".to_string()),
            ..Candidate::default()
        };
        let dup2 = Candidate {
            quote: "Original   quote.".to_string(),
            applicability: Some("重复项不应出现。".to_string()),
            ..Candidate::default()
        };
        let blank = Candidate {
            quote: "   ".to_string(),
            applicability: Some("空 quote 不应出现。".to_string()),
            ..Candidate::default()
        };
        let deduped = build_coach_prompt(Stage::Words, "Original quote.", None, &[dup, dup2, blank]);
        assert_eq!(deduped.matches("〈参考 ").count(), 1);
        assert!(deduped.contains("第一次出现的说明。"));
        assert!(!deduped.contains("重复项不应出现。"));
        assert!(!deduped.contains("空 quote 不应出现。"));

        // 最多 5 条参考。
        let many: Vec<Candidate> = (0..8)
            .map(|index| Candidate {
                quote: format!("Unique quote number {index}."),
                ..Candidate::default()
            })
            .collect();
        let capped = build_coach_prompt(Stage::Words, "Unique quote.", None, &many);
        assert_eq!(capped.matches("〈参考 ").count(), MAX_CANDIDATES);
        assert!(capped.contains("〈参考 5〉"));
        assert!(!capped.contains("〈参考 6〉"));

        // 超长 quote / 字段会截断并补省略号，不会把整段原样塞进 prompt。
        let long_quote = "word ".repeat(120);
        let long_field = "说明".repeat(200);
        let long = Candidate {
            quote: long_quote.clone(),
            applicability: Some(long_field.clone()),
            ..Candidate::default()
        };
        let truncated = build_coach_prompt(Stage::Words, "word", None, &[long]);
        let quote_prefix: String = long_quote.chars().take(MAX_GUIDANCE_QUOTE_CHARS - 1).collect();
        assert!(truncated.contains(&quote_prefix));
        assert!(!truncated.contains(&long_quote));
        let field_prefix: String = long_field.chars().take(MAX_GUIDANCE_FIELD_CHARS - 1).collect();
        assert!(truncated.contains(&field_prefix));
        assert!(!truncated.contains(&long_field));
        assert!(truncated.contains('…'));
    }

    // ---------------------------- parsing ----------------------------

    #[test]
    fn extracts_json_from_plain_fenced_and_prose_wrapped_output() {
        let payload = json!({"words":[{"term":"hazard ratio","meaning":"风险比"}]}).to_string();
        let selection = "The hazard ratio was 1.5.";
        let contents = [
            payload.clone(),
            format!("\u{feff}{payload}\n"),
            format!("```json\n{payload}\n```"),
            format!("```json{payload}```"),
            format!("好的，结果如下：\n```json\n{payload}\n```\n希望有帮助。"),
            format!("解释 {{not json}} 再看 {payload} 结束 }}"),
            format!("注意这里有个没闭合的花括号 {{ 然后才是答案 {payload}"),
        ];
        for content in contents {
            match parse_and_validate(Stage::Words, &content, selection) {
                Ok(Validated::Words(words)) => {
                    assert_eq!(words.len(), 1, "content: {content}");
                    assert_eq!(words[0].term, "hazard ratio");
                    assert_eq!(words[0].meaning, "风险比");
                }
                other => panic!("expected words for content {content:?}, got {:?}", other.is_ok()),
            }
        }

        // 字符串值里自带花括号与转义引号，对象结束位置不能被误判。
        let tricky = json!({"words":[{"term":"odds ratio","meaning":"比值比，含 {花括号} 与 \"引号\""}]}).to_string();
        let content = format!("说明：{{先看这里}} 然后 {tricky} ——完。");
        let parsed = extract_json_value(&content).unwrap();
        assert_eq!(parsed["words"][0]["meaning"], "比值比，含 {花括号} 与 \"引号\"");

        // 没有任何合法对象 / 未闭合 / 非对象数据。
        for bad in ["", "   ", "not json", "[1,2,3]", "{\"words\":[]", "前缀 {\"words\":[} 尾"] {
            assert!(extract_json_value(bad).is_err(), "bad input {bad:?}");
        }
    }

    // ---------------------------- words validation ----------------------------

    #[test]
    fn matched_verbatim_accepts_case_whitespace_and_wrapping_quotes() {
        let selection = "The Hazard   Ratio (HR) was 1.25, and the odds ratio was 2.0.";
        assert_eq!(matched_verbatim("Hazard   Ratio", selection).as_deref(), Some("Hazard   Ratio"));
        assert_eq!(matched_verbatim("hazard ratio", selection).as_deref(), Some("hazard ratio"));
        assert_eq!(
            matched_verbatim("\"odds ratio\"", selection).as_deref(),
            Some("odds ratio")
        );
        assert_eq!(matched_verbatim("  odds ratio  ", selection).as_deref(), Some("odds ratio"));
        assert!(matched_verbatim("hazardratios", selection).is_none());
        assert!(matched_verbatim("   ", selection).is_none());
        assert!(matched_verbatim("HRx", selection).is_none());
    }

    #[test]
    fn words_validation_filters_invalid_duplicates_and_caps_items() {
        let selection = "The hazard ratio (HR) was 1.25 (95% CI 1.05-1.49), indicating a modest but statistically significant association; the attributable fraction was 12%.";
        let output = json!({
            "words": [
                {"term": "hazard ratio", "meaning": "  风险比，衡量暴露组相对对照组的风险  ", "extra": 1},
                {"term": "Hazard   Ratio", "meaning": "重复项，应被去重"},
                {"term": "confidence interval", "meaning": "置信区间"},
                {"term": "95% CI", "meaning": "95% 置信区间"},
                {"term": "attributable fraction", "meaning": "归因分数"},
                {"term": "statistically significant", "meaning": "统计学显著"},
                {"term": "modest", "meaning": "幅度不大"},
                {"term": "sixth", "meaning": "不该出现"}
            ],
            "note": "extra top-level field is ignored"
        });
        let words = validate_words(&output, selection).unwrap();
        let terms: Vec<&str> = words.iter().map(|word| word.term.as_str()).collect();
        assert_eq!(
            terms,
            vec![
                "hazard ratio",
                "95% CI",
                "attributable fraction",
                "statistically significant",
                "modest"
            ]
        );
        assert_eq!(words.len(), MAX_WORDS);
        assert_eq!(words[0].meaning, "风险比，衡量暴露组相对对照组的风险");
        assert!(terms.iter().all(|term| selection.contains(*term)));

        // 只要有一条有效词条，其余坏词条就被过滤掉而不是整体重试。
        let mixed = json!({
            "words": [
                {"term": "not in the selection", "meaning": "无效"},
                {"term": "hazard ratio", "meaning": "风险比"}
            ]
        });
        let filtered = validate_words(&mixed, selection).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].term, "hazard ratio");

        // 空数组在 words 阶段是合法的（选文没有需要解释的难词）。
        assert!(validate_words(&json!({"words": []}), selection).unwrap().is_empty());

        // 4 条有效 → 保留 4；6 条有效 → 截到 5。
        let four = json!({"words": [
            {"term": "hazard ratio", "meaning": "a"},
            {"term": "95% CI", "meaning": "b"},
            {"term": "modest", "meaning": "c"},
            {"term": "attributable fraction", "meaning": "d"}
        ]});
        assert_eq!(validate_words(&four, selection).unwrap().len(), 4);
        let six = json!({"words": [
            {"term": "hazard ratio", "meaning": "a"},
            {"term": "95% CI", "meaning": "b"},
            {"term": "modest", "meaning": "c"},
            {"term": "attributable fraction", "meaning": "d"},
            {"term": "statistically significant", "meaning": "e"},
            {"term": "association", "meaning": "f"}
        ]});
        assert_eq!(validate_words(&six, selection).unwrap().len(), MAX_WORDS);
    }

    #[test]
    fn words_validation_rejects_all_invalid_items_and_enforces_limits() {
        let selection = "The hazard ratio was 1.25.";
        let err = validate_words(&json!({"words": "oops"}), selection).unwrap_err();
        assert!(err[0].contains("缺少 words 数组"), "{err:?}");

        let err = validate_words(
            &json!({"words": [{"term": "not in text", "meaning": "..."}]}),
            selection,
        )
        .unwrap_err();
        assert!(err[0].contains("words[0] 无效"), "{err:?}");
        assert!(err[0].contains("term 必须是选文中的原文片段"), "{err:?}");

        // meaning 空、过长；term 过长；非对象条目。
        let sixty = "字".repeat(MAX_WORD_MEANING_CHARS);
        let ok = validate_word(&json!({"term": "hazard ratio", "meaning": sixty}), selection).unwrap();
        assert_eq!(char_count(&ok.meaning), MAX_WORD_MEANING_CHARS);

        let err = validate_word(&json!({"term": "hazard ratio", "meaning": "   "}), selection).unwrap_err();
        assert!(err.contains("meaning 为空"), "{err}");

        let too_long = "字".repeat(MAX_WORD_MEANING_CHARS + 1);
        let err = validate_word(&json!({"term": "hazard ratio", "meaning": too_long}), selection).unwrap_err();
        assert!(err.contains("meaning 过长（61 字，上限 60"), "{err}");

        let err = validate_word(&json!({"term": "hazard ratio", "meaning": 123}), selection).unwrap_err();
        assert!(err.contains("meaning 为空"), "{err}");

        let long_selection = "a".repeat(MAX_WORD_TERM_CHARS + 1);
        let err = validate_word(
            &json!({"term": long_selection, "meaning": "很长的词"}),
            &long_selection,
        )
        .unwrap_err();
        assert!(err.contains("term 过长（81 字，上限 80"), "{err}");

        let err = validate_words(&json!({"words": ["hazard ratio"]}), selection).unwrap_err();
        assert!(err[0].contains("words[0] 无效"), "{err:?}");

        // 没有 words 键。
        assert!(validate_words(&json!({}), selection).is_err());
    }

    // ---------------------------- sentence validation ----------------------------

    #[test]
    fn sentence_validation_accepts_output_and_matches_wire_contract() {
        let sentence = validate_sentence(&valid_sentence_output(), valid_sentence_selection()).unwrap();
        assert_eq!(
            sentence.translation,
            "尽管这种药被广泛处方，但尚无已发表研究检验它是否与跌倒风险升高相关。"
        );
        assert_eq!(char_count(&sentence.translation), 34);
        assert_eq!(char_count(&sentence.meaning), 88);
        assert_eq!(sentence.structure.len(), 2);
        assert_eq!(sentence.structure[0].part, "让步状语");
        assert_eq!(sentence.structure[0].text, "Although the drug is widely prescribed");
        assert_eq!(sentence.structure[1].part, "主干");
        assert!(sentence.structure[1].text.contains("no published studies have examined whether"));
        assert_eq!(sentence.writing.label, "提出研究空白");
        assert_eq!(sentence.writing.points.len(), 2);

        let value = serde_json::to_value(success_sentence("coach-test-0001", sentence)).unwrap();
        assert_eq!(
            keys_of(&value),
            key_set(&["ok", "requestId", "stage", "words", "sentence", "error"])
        );
        assert_eq!(value["ok"], true);
        assert_eq!(value["requestId"], "coach-test-0001");
        assert_eq!(value["stage"], "sentence");
        assert_eq!(value["words"], json!([]));
        assert!(value["error"].is_null());
        assert_eq!(
            keys_of(&value["sentence"]),
            key_set(&["translation", "meaning", "structure", "writing", "tags"])
        );
        assert_eq!(
            value["sentence"]["translation"],
            "尽管这种药被广泛处方，但尚无已发表研究检验它是否与跌倒风险升高相关。"
        );
        assert_eq!(value["sentence"]["tags"], json!(["提出研究空白", "对比转折"]));
        assert_eq!(
            keys_of(&value["sentence"]["structure"][0]),
            key_set(&["part", "text", "note"])
        );
        assert_eq!(
            keys_of(&value["sentence"]["writing"]),
            key_set(&["label", "points"])
        );
        assert!(value["sentence"]["writing"]["points"].is_array());

        let words_value = serde_json::to_value(success_words(
            "coach-test-0001",
            vec![CoachWord { term: "hazard ratio".to_string(), meaning: "风险比".to_string() }],
        ))
        .unwrap();
        assert_eq!(
            keys_of(&words_value),
            key_set(&["ok", "requestId", "stage", "words", "sentence", "error"])
        );
        assert_eq!(words_value["ok"], true);
        assert_eq!(words_value["stage"], "words");
        assert!(words_value["sentence"].is_null());
        assert!(words_value["error"].is_null());
        assert_eq!(keys_of(&words_value["words"][0]), key_set(&["term", "meaning"]));

        // 反序列化也接受 camelCase 契约。
        let roundtrip: CoachResponse = serde_json::from_value(value).unwrap();
        assert!(roundtrip.ok);
        assert_eq!(roundtrip.request_id, "coach-test-0001");
        assert_eq!(roundtrip.sentence.unwrap().writing.label, "提出研究空白");
    }

    #[test]
    fn sentence_validation_filters_bad_parts_and_caps_outputs() {
        let selection = "The drug is safe. It reduces falls by 20%.";
        let note61 = "x".repeat(MAX_PART_NOTE_CHARS + 1);
        let point81 = "p".repeat(MAX_WRITING_POINT_CHARS + 1);
        let output = json!({
            "translation": "该药是安全的，可使跌倒减少 20%。",
            "meaning": "这句话先说明药物安全，再给出跌倒减少 20% 的结果。",
            "structure": [
                {"part": "主干", "text": "It reduces falls by 20%", "note": "说明效果。"},
                {"part": "错句", "text": "not in the selection", "note": "应被丢弃"},
                {"part": "无关", "text": "The drug is safe", "note": note61},
                {"part": "背景", "text": "The drug is safe", "note": "背景句。"},
                {"part": "重复", "text": "The drug is safe", "note": "重复项也保留。"},
                {"part": "多余1", "text": "The drug is safe", "note": "n1"},
                {"part": "多余2", "text": "The drug is safe", "note": "n2"}
            ],
            "writing": {"label": "报告发现", "points": [point81, " 短要点。 ", "第二条。", "第三条。", "第四条。"]}
        });
        let sentence = validate_sentence(&output, selection).unwrap();
        let parts: Vec<&str> = sentence.structure.iter().map(|part| part.part.as_str()).collect();
        assert_eq!(parts, vec!["主干", "背景", "重复", "多余1", "多余2"]);
        assert!(sentence.structure.iter().all(|part| part.text != "not in the selection"));
        assert!(sentence.structure.iter().all(|part| part.note != note61));
        assert_eq!(sentence.writing.label, "报告发现");
        assert_eq!(sentence.writing.points, vec!["短要点。", "第二条。", "第三条。"]);
        assert_eq!(sentence.writing.points.len(), MAX_WRITING_POINTS);

        // 没有任何有效成分 → 重试错误里要带出具体原因。
        let err = validate_sentence(
            &json!({
                "translation": "有讲解。",
                "meaning": "有讲解。",
                "structure": [{"part": "主干", "text": "not in the selection", "note": "x"}],
                "writing": {"label": "报告发现", "points": ["要点。"]}
            }),
            selection,
        )
        .unwrap_err();
        assert!(err.iter().any(|e| e.contains("structure[0] 无效")), "{err:?}");
        assert!(err.iter().any(|e| e.contains("text 必须能在选文中逐字找到")), "{err:?}");

        // 所有要点都无效 → 重试错误。
        let err = validate_sentence(
            &json!({
                "translation": "有讲解。",
                "meaning": "有讲解。",
                "structure": [{"part": "主干", "text": "The drug is safe", "note": "主干。"}],
                "writing": {"label": "报告发现", "points": [point81, "   "]}
            }),
            selection,
        )
        .unwrap_err();
        assert!(err.iter().any(|e| e.contains("writing.points 至少需要 1 条有效要点")), "{err:?}");
    }

    #[test]
    fn sentence_validation_enforces_meaning_label_minimums_and_lengths() {
        let selection = "The drug is safe.";
        let too_long_meaning = "字".repeat(MAX_SENTENCE_MEANING_CHARS + 1);
        let long_label = "这是一个超过十个字的写作动作标签"; // 16 字
        let output = json!({
            "translation": "该药是安全的。",
            "meaning": too_long_meaning,
            "structure": [],
            "writing": {"label": long_label, "points": []}
        });
        let err = validate_sentence(&output, selection).unwrap_err();
        let joined = err.join("\n");
        assert!(joined.contains("meaning 过长（261 字，上限 260）"), "{joined}");
        assert!(joined.contains("structure 至少需要 1 个有效成分"), "{joined}");
        assert!(joined.contains("writing.label 过长（16 字，上限 10）"), "{joined}");
        assert!(joined.contains("writing.points 至少需要 1 条有效要点"), "{joined}");

        // 恰好 260 字 + 恰好 10 字的 label 可以通过。
        let exact_meaning = "字".repeat(MAX_SENTENCE_MEANING_CHARS);
        assert_eq!(char_count("这是一个超过十字的标签"), 11); // 反例：11 字应被拒
        let ok = validate_sentence(
            &json!({
                "translation": "该药是安全的。",
                "meaning": exact_meaning,
                "structure": [{"part": "主干", "text": "The drug is safe", "note": "主干。"}],
                "writing": {"label": "这是一个超过十字的标签", "points": ["要点一。"]}
            }),
            selection,
        );
        assert!(ok.is_err());
        let ok = validate_sentence(
            &json!({
                "translation": "该药是安全的。",
                "meaning": exact_meaning,
                "structure": [{"part": "主干", "text": "The drug is safe", "note": "主干。"}],
                "writing": {"label": "这是一个恰好十字", "points": ["要点一。"]}
            }),
            selection,
        );
        assert!(ok.is_ok());

        // 缺失结构与写作对象、类型错误。
        let err = validate_sentence(
            &json!({"translation": "有讲解。", "meaning": "有讲解。"}),
            selection,
        )
        .unwrap_err();
        let joined = err.join("\n");
        assert!(joined.contains("缺少 structure 数组"), "{joined}");
        assert!(joined.contains("缺少 writing 对象"), "{joined}");

        let err = validate_sentence(
            &json!({"translation": "有讲解。", "meaning": "有讲解。", "structure": "oops", "writing": {"label": "报告发现", "points": "oops"}}),
            selection,
        )
        .unwrap_err();
        let joined = err.join("\n");
        assert!(joined.contains("structure 必须是数组"), "{joined}");
        assert!(joined.contains("writing.points 必须是字符串数组"), "{joined}");

        // 顶层不是对象 / meaning 为空。
        assert!(validate_sentence(&json!(["oops"]), selection).is_err());
        let err = validate_sentence(
            &json!({
                "translation": "有讲解。",
                "meaning": "   ",
                "structure": [{"part": "主干", "text": "The drug is safe", "note": "主干。"}],
                "writing": {"label": "报告发现", "points": ["要点。"]}
            }),
            selection,
        )
        .unwrap_err();
        assert!(err.iter().any(|e| e == "meaning 为空"), "{err:?}");

        // text 必须逐字来自选文；可忽略大小写/空白差异；part 过长被过滤。
        let err = validate_sentence(
            &json!({
                "translation": "有讲解。",
                "meaning": "有讲解。",
                "structure": [{"part": "主干", "text": "The drug is safe.", "note": "主干。"}],
                "writing": {"label": "报告发现", "points": ["要点。"]}
            }),
            "the drug is safe",
        )
        .unwrap_err();
        assert!(err.iter().any(|e| e.contains("text 必须能在选文中逐字找到")), "{err:?}");
        let upper = validate_sentence(
            &json!({
                "translation": "这种药是安全的。",
                "meaning": "有讲解。",
                "structure": [{"part": "主干", "text": "THE DRUG   IS SAFE", "note": "主干。"}],
                "writing": {"label": "报告发现", "points": ["要点。"]}
            }),
            "The drug is safe.",
        )
        .unwrap();
        assert_eq!(upper.structure[0].text, "THE DRUG IS SAFE");

        let long_part = "成".repeat(MAX_PART_CHARS + 1);
        let err = validate_sentence(
            &json!({
                "translation": "有讲解。",
                "meaning": "有讲解。",
                "structure": [{"part": long_part, "text": "The drug is safe", "note": "主干。"}],
                "writing": {"label": "报告发现", "points": ["要点。"]}
            }),
            selection,
        )
        .unwrap_err();
        assert!(err.iter().any(|e| e.contains("part 过长（21 字，上限 20）")), "{err:?}");
    }

    // ---------------------------- retry loop ----------------------------

    #[test]
    fn words_retry_once_with_validation_feedback_then_succeeds() {
        let request = req("words", SELECTION);
        let input = validate_request(&request).unwrap();
        let mut calls: Vec<(String, u64)> = Vec::new();
        let mut call_no = 0usize;
        let response = run_coach_loop(&input, &[], |prompt, timeout_ms| -> Result<String, ProviderError> {
            calls.push((prompt.to_string(), timeout_ms));
            call_no += 1;
            if call_no == 1 {
                Ok("I think the answer is: {\"words\":[{\"term\":\"not in selection\",\"meaning\":\"乱写\"}]}".to_string())
            } else {
                Ok("```json\n{\"words\":[{\"term\":\"published\",\"meaning\":\"已发表的\"}]}\n```".to_string())
            }
        });

        assert!(response.ok);
        assert_eq!(response.stage, "words");
        assert_eq!(response.request_id, "coach-test-0001");
        assert_eq!(response.words.len(), 1);
        assert_eq!(response.words[0].term, "published");
        assert_eq!(response.words[0].meaning, "已发表的");
        assert!(response.sentence.is_none());
        assert!(response.error.is_none());

        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].1, WORDS_TIMEOUT_MS);
        assert_eq!(calls[1].1, WORDS_TIMEOUT_MS);
        assert!(calls[0].0.contains(SELECTION));
        assert!(!calls[0].0.contains("上一次输出未通过校验"));
        // 第二次 prompt 保留原始任务与选文，并附上具体校验反馈与上次输出节选。
        assert!(calls[1].0.contains(SELECTION));
        assert!(calls[1].0.contains("上一次输出未通过校验"));
        assert!(calls[1].0.contains("term 必须是选文中的原文片段"));
        assert!(calls[1].0.contains("not in selection"));
        assert!(calls[1].0.contains("<previous_response>"));
        assert!(calls[1].0.contains("只输出一个 JSON 对象"));
        // 上次回答只作为校验反馈的节选附在 <previous_response> 里，便于模型定点修正。
        assert!(calls[1]
            .0
            .contains("I think the answer is: {\"words\":[{\"term\":\"not in selection\""));
    }

    #[test]
    fn sentence_empty_meaning_triggers_retry_and_can_recover() {
        let request = req("sentence", SELECTION);
        let input = validate_request(&request).unwrap();
        let mut calls = 0usize;
        let response = run_coach_loop(&input, &[], |prompt, timeout_ms| -> Result<String, ProviderError> {
            calls += 1;
            assert_eq!(timeout_ms, SENTENCE_TIMEOUT_MS);
            if calls == 1 {
                Ok(json!({
                    "translation": "尚无已发表研究检验这种合用是否与跌倒风险升高相关。",
                    "meaning": "   ",
                    "structure": [{"part": "主干", "text": "published", "note": "说明原文"}],
                    "writing": {"label": "提出研究空白", "points": ["用否定主语强调空白。"]}
                })
                .to_string())
            } else {
                assert!(prompt.contains("meaning 为空"));
                Ok(json!({
                    "translation": "尚无已发表研究检验这种合用是否与跌倒风险升高相关。",
                    "meaning": "这句话用否定主语 no published studies have examined whether 指出研究空白，说明该合用与跌倒风险的关系尚不清楚。",
                    "structure": [{"part": "主干", "text": "no published studies have examined whether", "note": "用否定主语指出证据空白。"}],
                    "writing": {"label": "提出研究空白", "points": ["用 no published studies have examined whether 引出空白。"]}
                })
                .to_string())
            }
        });
        assert_eq!(calls, 2);
        assert!(response.ok);
        assert_eq!(response.stage, "sentence");
        assert_eq!(response.words, Vec::<CoachWord>::new());
        let sentence = response.sentence.expect("sentence success must carry sentence");
        assert_eq!(
            sentence.translation,
            "尚无已发表研究检验这种合用是否与跌倒风险升高相关。"
        );
        assert!(sentence.meaning.contains("指出研究空白"));
        assert_eq!(sentence.structure.len(), 1);
        assert_eq!(sentence.structure[0].part, "主干");
        assert_eq!(sentence.writing.label, "提出研究空白");
        assert!(response.error.is_none());
    }

    #[test]
    fn invalid_output_after_two_attempts_returns_friendly_error() {
        let request = req("sentence", SELECTION);
        let input = validate_request(&request).unwrap();
        let mut calls = 0usize;
        let response = run_coach_loop(&input, &[], |_, _| -> Result<String, ProviderError> {
            calls += 1;
            Ok("not json at all".to_string())
        });
        assert_eq!(calls, MAX_MODEL_ATTEMPTS);
        assert!(!response.ok);
        assert_eq!(response.stage, "sentence");
        assert_eq!(response.request_id, "coach-test-0001");
        assert!(response.words.is_empty());
        assert!(response.sentence.is_none());
        let error = response.error.expect("error must be present");
        assert_eq!(error.code, "invalid_output");
        assert_eq!(error.message, "这次没有整理好讲解，请再试一次。");

        // 输出合法 JSON 但结构不对（把 words 结果当成 sentence 交付）同样重试后失败。
        let mut calls = 0usize;
        let response = run_coach_loop(&input, &[], |_, _| -> Result<String, ProviderError> {
            calls += 1;
            Ok("{\"words\":[]}".to_string())
        });
        assert_eq!(calls, 2);
        assert_eq!(response.error.unwrap().code, "invalid_output");
    }

    #[test]
    fn provider_errors_map_to_friendly_chinese_without_retry() {
        let request = req("words", SELECTION);
        let input = validate_request(&request).unwrap();
        let cases = [
            ("timeout", "timeout", MSG_NETWORK),
            ("network_error", "network_error", MSG_NETWORK),
            ("auth_error", "auth_error", MSG_AUTH),
            ("rate_limited", "rate_limited", MSG_RATE_LIMITED),
            ("not_found", "model_unavailable", MSG_MODEL_UNAVAILABLE),
            ("cancelled", "cancelled", MSG_CANCELLED),
            ("provider_error", "provider_error", MSG_PROVIDER),
            ("parse_error", "provider_error", MSG_PROVIDER),
            ("something_new", "provider_error", MSG_PROVIDER),
        ];
        for (class, expected_code, expected_message) in cases {
            let mut calls = 0usize;
            let response = run_coach_loop(&input, &[], |_, _| -> Result<String, ProviderError> {
                calls += 1;
                Err(ProviderError {
                    class: class.to_string(),
                    http_status: Some(503),
                    retryable: true,
                    provider_request_id: Some("req-raw-123".to_string()),
                    message: "raw upstream: invalid api key sk-secret and stack trace".to_string(),
                })
            });
            assert_eq!(calls, 1, "provider error class {class} must not retry");
            assert!(!response.ok, "class {class}");
            assert_eq!(response.stage, "words");
            assert!(response.words.is_empty());
            assert!(response.sentence.is_none());
            let error = response.error.as_ref().expect("error present");
            assert_eq!(error.code, expected_code, "class {class}");
            assert_eq!(error.message, expected_message, "class {class}");

            let serialized = serde_json::to_string(&response).unwrap();
            assert!(!serialized.contains("sk-secret"), "class {class}");
            assert!(!serialized.contains("raw upstream"), "class {class}");
            assert!(!serialized.contains("req-raw-123"), "class {class}");
            assert!(!serialized.contains("503"), "class {class}");
            assert!(!serialized.contains("http_status"), "class {class}");
        }
    }

    // ---------------------------- request validation + config ----------------------------

    #[test]
    fn request_validation_rejects_bad_inputs_with_structured_errors() {
        let conn = Connection::open_in_memory().unwrap();

        let mut request = req("explain", SELECTION);
        let response = run_coach(&conn, &request, None, None);
        assert!(!response.ok);
        assert_eq!(response.stage, "explain");
        assert_eq!(response.request_id, "coach-test-0001");
        let error = response.error.unwrap();
        assert_eq!(error.code, "invalid_request");
        assert!(error.message.contains("不支持的 stage"), "{}", error.message);

        request = req("", SELECTION);
        let error = run_coach(&conn, &request, None, None).error.unwrap();
        assert!(error.message.contains("缺少 stage"), "{}", error.message);

        // requestId 过短 / 过长 / 缺失。
        let long_id = "x".repeat(81);
        for bad_id in ["abc", "", long_id.as_str()] {
            request = req("words", SELECTION);
            request.request_id = bad_id.to_string();
            let response = run_coach(&conn, &request, None, None);
            assert!(!response.ok);
            assert_eq!(response.stage, "words");
            assert!(response.words.is_empty());
            let error = response.error.unwrap();
            assert_eq!(error.code, "invalid_request");
            assert_eq!(error.message, "requestId 长度需为 8–80 个字符。");
            assert!(char_count(&response.request_id) <= MAX_REQUEST_ID_CHARS);
        }

        // 空选文（含纯空白）。
        for empty in ["", "   \n\t  "] {
            request = req("sentence", empty);
            let response = run_coach(&conn, &request, None, None);
            assert!(!response.ok);
            assert_eq!(response.stage, "sentence");
            let error = response.error.unwrap();
            assert_eq!(error.code, "invalid_request");
            assert_eq!(error.message, "请先选中要讲解的内容。");
        }

        // 超长选文（2001 字符）。
        request = req("words", &"a".repeat(MAX_SELECTION_CHARS + 1));
        let response = run_coach(&conn, &request, None, None);
        let error = response.error.unwrap();
        assert_eq!(error.code, "invalid_request");
        assert_eq!(error.message, "选中的内容有点长，请选一句或一小段。");

        // 校验在 provider 检查之前：无效请求不会被报成 not_configured。
        request = req("words", "   ");
        let response = run_coach(&conn, &request, None, None);
        assert_eq!(response.error.unwrap().code, "invalid_request");
    }

    #[test]
    fn request_validation_trims_context_and_accepts_boundaries() {
        // requestId 边界 8 / 80，选文边界 2000。
        let mut request = req("words", "hello world");
        request.request_id = "a".repeat(MIN_REQUEST_ID_CHARS);
        assert!(validate_request(&request).is_ok());
        request.request_id = "a".repeat(MAX_REQUEST_ID_CHARS);
        assert!(validate_request(&request).is_ok());

        request = req("sentence", &"a".repeat(MAX_SELECTION_CHARS));
        let input = validate_request(&request).unwrap();
        assert_eq!(char_count(&input.selection_text), MAX_SELECTION_CHARS);

        // stage 容错大小写与空白；selectionText 会 trim；相邻上下文被 cap 到 500 字。
        request = req("  Sentence ", "  hello world  ");
        request.neighbor_context = Some(format!("  {}  ", "context ".repeat(100)));
        let input = validate_request(&request).unwrap();
        assert_eq!(input.stage, Stage::Sentence);
        assert_eq!(input.selection_text, "hello world");
        let context = input.neighbor_context.unwrap();
        assert_eq!(char_count(&context), MAX_NEIGHBOR_CHARS);
        assert!(context.starts_with("context context"));
        assert!(context.ends_with('…'));

        // 纯空白相邻上下文按 None 处理。
        request = req("words", "hello world");
        request.neighbor_context = Some("   ".to_string());
        assert!(validate_request(&request).unwrap().neighbor_context.is_none());

        // 多余的未知字段不破坏反序列化（前端可能附带额外字段）。
        let parsed: CoachRequest = serde_json::from_value(json!({
            "requestId": "coach-test-0001",
            "stage": "words",
            "selectionText": "hello world",
            "documentId": "doc-1",
            "neighborContext": null,
            "unknownField": 1
        }))
        .unwrap();
        assert_eq!(parsed.request_id, "coach-test-0001");
        assert_eq!(parsed.document_id.as_deref(), Some("doc-1"));
        assert!(parsed.neighbor_context.is_none());
    }

    #[test]
    fn missing_provider_or_secret_returns_not_configured_without_calling_model() {
        // 用真正迁移过的空库：providers 表存在但没有 chat provider。
        let (conn, path) = temp_db("noprov");
        let request = req("words", SELECTION);

        // 库里没有 chat provider。
        let response = run_coach(&conn, &request, None, None);
        assert!(!response.ok);
        assert_eq!(response.request_id, "coach-test-0001");
        assert_eq!(response.stage, "words");
        assert!(response.words.is_empty());
        assert!(response.sentence.is_none());
        let error = response.error.unwrap();
        assert_eq!(error.code, "not_configured");
        assert_eq!(error.message, "先在设置里填写 AI 密钥，再回来划词。");

        // 有 provider 但没有 key_ref，也没有可用密钥。
        let provider = ProviderRow {
            id: "prov_chat".to_string(),
            role: "chat".to_string(),
            label: "测试模型".to_string(),
            base_url: "http://127.0.0.1:1".to_string(),
            model: "test-model".to_string(),
            key_ref: None,
            dimension: None,
            enabled: true,
            last_test_status: String::new(),
        };
        let response = run_coach(&conn, &request, Some(&provider), None);
        assert_eq!(response.error.unwrap().code, "not_configured");
        let response = run_coach(&conn, &request, Some(&provider), Some("   "));
        assert_eq!(response.error.unwrap().code, "not_configured");

        let mut empty_key_ref = provider;
        empty_key_ref.key_ref = Some("   ".to_string());
        let response = run_coach(&conn, &request, Some(&empty_key_ref), None);
        assert_eq!(response.error.unwrap().code, "not_configured");

        // stage 回显：sentence 报错也保持 stage=sentence。
        let sentence_request = req("sentence", SELECTION);
        let response = run_coach(&conn, &sentence_request, None, None);
        assert_eq!(response.stage, "sentence");
        assert_eq!(response.error.unwrap().code, "not_configured");

        drop(conn);
        std::fs::remove_file(path).ok();
    }

    // ---------------------------- retrieval + internal fallback ----------------------------

    #[test]
    fn retrieved_builtin_knowledge_is_hidden_guidance_only() {
        let (conn, path) = temp_db("kb");
        // 空库/未命中：没有候选，但 fetch 不报错、讲解仍可继续。
        assert!(fetch_candidates(&conn, "coach-test-0001", "zzzznotfound").is_empty());
        assert!(fetch_candidates(&conn, "coach-test-0002", SELECTION).is_empty());

        // 播种内置知识库后，用一条真实内置例句查询应能命中。
        reference::ensure_builtin_catalog(&conn).unwrap();
        let seeded = crate::knowledge::ensure_bundled_pack(&conn).unwrap();
        assert!(seeded > 0, "bundled knowledge pack must seed into a fresh DB");
        let query = "However, no published studies have examined whether concomitant gabapentin therapy is associated with an increased risk of accidental opioid-related death in patients receiving opioids.";
        let candidates = fetch_candidates(&conn, "coach-test-0003", query);
        assert!(!candidates.is_empty(), "expected builtin candidates for a builtin quote");
        assert!(candidates.len() <= MAX_CANDIDATES);
        assert!(candidates.iter().all(|candidate| !candidate.quote.trim().is_empty()));

        // 检索结果进入 prompt 时，只保留隐性写作提示，不泄漏任何 ID/来源/许可/原始 JSON。
        let prompt = build_coach_prompt(Stage::Sentence, query, None, &candidates);
        assert!(prompt.contains("内部写作参考"));
        assert!(prompt.contains("〈参考 1〉"));
        assert!(prompt.contains("写作动作：研究空白"));
        assert!(prompt.contains("适用情境："));
        assert!(prompt.contains("措辞提示："));
        assert!(prompt.contains("参考例句："));
        for candidate in &candidates {
            assert!(!candidate.candidate_id.is_empty());
            assert!(!prompt.contains(&candidate.candidate_id), "candidate_id leaked");
            assert!(!prompt.contains(&candidate.reference_id), "reference_id leaked");
            assert!(!prompt.contains(&candidate.quote_hash), "quote_hash leaked");
            if !candidate.source_title.trim().is_empty() {
                assert!(
                    !prompt.contains(&candidate.source_title),
                    "source title leaked: {}",
                    candidate.source_title
                );
            }
            if let Some(attr) = candidate.attribution.as_deref().filter(|attr| !attr.trim().is_empty()) {
                assert!(!prompt.contains(attr), "attribution leaked: {attr}");
            }
        }
        for forbidden in ["candidate_id", "reference_id", "source_title", "analysis_json", "architecture", "move_code", "license"] {
            assert!(!prompt.contains(forbidden), "internal field {forbidden} leaked into prompt");
        }

        drop(conn);
        std::fs::remove_file(path).ok();
    }

    fn has_cjk(text: &str) -> bool {
        text.chars().any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch))
    }

    // 18 条真实风格的学术选区（均非内置知识库原句），覆盖背景、空白、目的、方法、结果、
    // 解释、局限、展望等写法。整句 AND 查询在它们上应当 0 命中；关键词兜底必须仍能给出
    // 3–5 条内置候选，并把中文 applicability / expression 带入隐性提示。
    const REALISTIC_SELECTIONS: &[&str] = &[
        r#"Although the pathogenesis of Alzheimer's disease remains incompletely understood, accumulating evidence suggests that chronic neuroinflammation plays a central role in disease progression."#,
        r#"However, existing studies have several limitations, including small sample sizes and the lack of longitudinal follow-up."#,
        r#"In this study, we aimed to investigate the association between sleep duration and the risk of cardiovascular disease in middle-aged adults."#,
        r#"A total of 1,245 participants were enrolled and followed for a median of 8.5 years."#,
        r#"The results showed that participants with short sleep duration had a significantly higher risk of cardiovascular events compared with those with normal sleep duration."#,
        r#"These findings suggest that improving sleep hygiene may represent a promising strategy for reducing cardiovascular risk."#,
        r#"To the best of our knowledge, this is the first study to examine the combined effects of diet and physical activity on cognitive decline."#,
        r#"Despite these promising results, the underlying mechanisms remain unclear and warrant further investigation."#,
        r#"Future studies with larger sample sizes and longer follow-up periods are needed to confirm our findings."#,
        r#"Taken together, our results indicate that mitochondrial dysfunction is a key driver of cellular senescence."#,
        r#"Recent advances in single-cell sequencing have enabled researchers to characterize cellular heterogeneity at unprecedented resolution."#,
        r#"There was a significant difference in overall survival between the two groups (p < 0.001)."#,
        r#"We performed a retrospective analysis of medical records from patients admitted to our hospital between January 2018 and December 2022."#,
        r#"Consistent with previous studies, we found no significant association between baseline body mass index and mortality."#,
        r#"The present study provides new insights into the molecular mechanisms underlying tumor immune evasion."#,
        r#"One possible explanation for this discrepancy is that our study population differed in age and baseline comorbidities."#,
        r#"These data should be interpreted with caution given the observational nature of the study."#,
        r#"Nevertheless, the findings highlight the importance of early screening and timely intervention (Wang et al., 2021)."#,
    ];

    #[test]
    fn fallback_tokens_keep_writing_signals_and_drop_function_words() {
        let tokens = fallback_tokens(
            "However, existing studies have several limitations, including small sample sizes (n = 24) and a lack of longitudinal follow-up. However, these limitations remain.",
        );
        assert_eq!(tokens.iter().filter(|t| t.as_str() == "however").count(), 1, "tokens must be deduplicated");
        for expected in [
            "however", "existing", "studies", "several", "limitations", "including", "small", "sample",
            "sizes", "lack", "longitudinal", "follow", "remain",
        ] {
            assert!(tokens.contains(&expected.to_string()), "missing content token {expected}");
        }
        for dropped in ["have", "and", "the", "of", "these", "n", "24", "a"] {
            assert!(!tokens.contains(&dropped.to_string()), "function/digit token {dropped} must be dropped");
        }
        // 纯中文选区（没有可检索的英文实词）不产生关键词查询，也不报错。
        assert!(fallback_tokens("这项研究检验了不同剂量之间的关联。").is_empty());
        assert_eq!(
            fallback_tokens("However, 这项研究的结果 suggest a clear gap."),
            vec!["however".to_string(), "suggest".to_string(), "clear".to_string(), "gap".to_string()]
        );
        // 超长选区的兜底查询数有上限，不会因为几千字符而打出成百次本地检索。
        let long_selection = (0..40).map(|i| format!("term{i:02}")).collect::<Vec<_>>().join(" ");
        assert_eq!(fallback_tokens(&long_selection).len(), 40);
        assert_eq!(
            fallback_tokens(&long_selection).into_iter().take(MAX_FALLBACK_TOKENS).count(),
            MAX_FALLBACK_TOKENS
        );
    }

    #[test]
    fn keyword_fallback_gives_hidden_guidance_for_realistic_selections() {
        let (conn, path) = temp_db("fallback");
        reference::ensure_builtin_catalog(&conn).unwrap();
        assert!(crate::knowledge::ensure_bundled_pack(&conn).unwrap() > 0);

        let mut primary_hits = 0usize;
        let mut chinese_applicability = 0usize;
        let mut chinese_expression = 0usize;
        for (index, selection) in REALISTIC_SELECTIONS.iter().enumerate() {
            let request_id = format!("coach-fb-{index:04}");
            let (total, _) = retrieve_candidates(&conn, &request_id, selection, MAX_CANDIDATES).unwrap();
            if total > 0 {
                primary_hits += 1;
            }

            let candidates = fetch_candidates(&conn, &request_id, selection);
            assert!(!candidates.is_empty(), "no hidden-guidance candidates for realistic selection #{index}: {selection}");
            assert!(candidates.len() <= MAX_CANDIDATES);
            assert!(
                candidates.len() >= MIN_PRIMARY_CANDIDATES,
                "expected 3-5 hidden-guidance candidates for #{index}, got {}",
                candidates.len()
            );

            let prompt = build_coach_prompt(Stage::Sentence, selection, None, &candidates);
            let has_cn_applicability = candidates
                .iter()
                .any(|candidate| candidate.applicability.as_deref().map(has_cjk).unwrap_or(false));
            let has_cn_expression = candidates.iter().any(|candidate| {
                candidate
                    .analysis_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .and_then(|value| value.get("expression").and_then(Value::as_str).map(has_cjk))
                    .unwrap_or(false)
            });
            if has_cn_applicability {
                chinese_applicability += 1;
            }
            if has_cn_expression {
                chinese_expression += 1;
            }
            assert!(has_cn_applicability, "no Chinese applicability in hidden guidance for #{index}");
            assert!(prompt.contains("内部写作参考"), "prompt missing hidden guidance section for #{index}");
            assert!(prompt.contains("适用情境："), "prompt missing applicability for #{index}");
            assert!(prompt.contains("措辞提示："), "prompt missing wording hint for #{index}");
            assert!(prompt.contains("参考例句："), "prompt missing quote for #{index}");
            for candidate in &candidates {
                assert!(!prompt.contains(&candidate.reference_id), "reference_id leaked for #{index}");
                assert!(!prompt.contains(&candidate.candidate_id), "candidate_id leaked for #{index}");
                if !candidate.source_title.trim().is_empty() {
                    assert!(!prompt.contains(&candidate.source_title), "source_title leaked for #{index}");
                }
            }
            println!(
                "[retrieval] #{index:02} full_sentence_hits={total} candidates={} moves={:?}",
                candidates.len(),
                candidates.iter().filter_map(|c| c.move_code.clone()).collect::<Vec<_>>()
            );
        }
        println!(
            "[retrieval] realistic_selections={} full_sentence_hits={primary_hits} chinese_applicability={chinese_applicability} chinese_expression={chinese_expression}",
            REALISTIC_SELECTIONS.len()
        );
        assert_eq!(primary_hits, 0, "full-sentence AND retrieval unexpectedly hit; fallback evidence invalid");
        assert_eq!(chinese_applicability, REALISTIC_SELECTIONS.len());
        assert_eq!(chinese_expression, REALISTIC_SELECTIONS.len());

        drop(conn);
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn internal_error_keeps_contract_shape_and_echoes_request_id() {
        let request = CoachRequest {
            request_id: "coach-db-fail-0001".to_string(),
            stage: " Sentence ".to_string(),
            selection_text: SELECTION.to_string(),
            document_id: None,
            neighbor_context: None,
        };
        let response = internal_error(&request);
        assert!(!response.ok);
        assert_eq!(response.request_id, "coach-db-fail-0001");
        assert_eq!(response.stage, "sentence");
        assert!(response.words.is_empty());
        assert!(response.sentence.is_none());
        let error = response.error.unwrap();
        assert_eq!(error.code, "internal_error");
        assert_eq!(error.message, "暂时无法读取配置，请稍后再试。");
    }

    // ---------------------------- sentence tags (v0.6) ----------------------------

    #[test]
    fn sentence_tags_are_validated_trimmed_deduped_and_capped() {
        let selection = valid_sentence_selection();
        let sentence = validate_sentence(&valid_sentence_output(), selection).unwrap();
        assert_eq!(sentence.tags, vec!["提出研究空白", "对比转折"]);

        // 省略 tags（旧模型输出/旧缓存）→ 空数组，不报错。
        let mut no_tags = valid_sentence_output();
        no_tags.as_object_mut().unwrap().remove("tags");
        assert!(validate_sentence(&no_tags, selection).unwrap().tags.is_empty());

        let mut null_tags = valid_sentence_output();
        null_tags["tags"] = json!(null);
        assert!(validate_sentence(&null_tags, selection).unwrap().tags.is_empty());

        // 过滤空白、超长、非字符串项；按归一化键去重；最多保留 5 个。
        let overlong = "长".repeat(MAX_SENTENCE_TAG_CHARS + 1);
        let mut messy = valid_sentence_output();
        messy["tags"] = json!([
            "  对比转折  ",
            "",
            "   ",
            overlong,
            "对比转折",
            12,
            "定义概念",
            "综述研究",
            "说明方法",
            "报告结果",
            "解释机制",
        ]);
        let tags = validate_sentence(&messy, selection).unwrap().tags;
        assert_eq!(tags, vec!["对比转折", "定义概念", "综述研究", "说明方法", "报告结果"]);
        assert_eq!(tags.len(), MAX_SENTENCE_TAGS);

        // 非数组是硬错误（触发重试），不会静默丢弃。
        messy["tags"] = json!("对比转折");
        let errors = validate_sentence(&messy, selection).unwrap_err();
        assert!(errors.iter().any(|error| error.contains("tags 必须是字符串数组")), "{errors:?}");
    }

    // ---------------------------- sentence translation (v0.8) ----------------------------

    #[test]
    fn sentence_translation_is_required_length_checked_and_legacy_payloads_still_load() {
        let selection = valid_sentence_selection();

        // 新调用缺少 translation：必须报错触发重试，不会静默返回空译文。
        let mut missing = valid_sentence_output();
        missing.as_object_mut().unwrap().remove("translation");
        let errors = validate_sentence(&missing, selection).unwrap_err();
        assert!(errors.iter().any(|e| e == "translation 为空"), "{errors:?}");

        // 空白 translation 等同缺失；非字符串同样按缺失处理。
        let mut blank = valid_sentence_output();
        blank["translation"] = json!("   ");
        let errors = validate_sentence(&blank, selection).unwrap_err();
        assert!(errors.iter().any(|e| e == "translation 为空"), "{errors:?}");
        let mut numeric = valid_sentence_output();
        numeric["translation"] = json!(123);
        let errors = validate_sentence(&numeric, selection).unwrap_err();
        assert!(errors.iter().any(|e| e == "translation 为空"), "{errors:?}");

        // 超长报错；恰好 240 字可通过；前后空白会被折叠。
        let too_long = "译".repeat(MAX_SENTENCE_TRANSLATION_CHARS + 1);
        let mut over = valid_sentence_output();
        over["translation"] = json!(too_long);
        let errors = validate_sentence(&over, selection).unwrap_err();
        assert!(
            errors
                .iter()
                .any(|e| e.contains("translation 过长（241 字，上限 240）")),
            "{errors:?}"
        );
        let mut exact = valid_sentence_output();
        exact["translation"] = json!(format!("  {}  ", "译".repeat(MAX_SENTENCE_TRANSLATION_CHARS)));
        let sentence = validate_sentence(&exact, selection).unwrap();
        assert_eq!(char_count(&sentence.translation), MAX_SENTENCE_TRANSLATION_CHARS);
        assert_eq!(char_count(&sentence.meaning), 88, "meaning 仍是解析而不是翻译");

        // 旧 v0.7 结果没有 translation：反序列化不失败（旧缓存兼容），序列化补空串。
        let legacy = json!({
            "meaning": "旧版解析。",
            "structure": [{"part": "主干", "text": "The drug is safe", "note": "主干。"}],
            "writing": {"label": "报告发现", "points": ["要点。"]},
            "tags": ["报告结果"]
        });
        let parsed: CoachSentence = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.translation, "");
        assert_eq!(parsed.meaning, "旧版解析。");
        assert_eq!(parsed.tags, vec!["报告结果"]);
        let serialized = serde_json::to_value(&parsed).unwrap();
        assert_eq!(serialized["translation"], "");

        // 新输出序列化始终带 translation 字段，供前端直接读取。
        let fresh = serde_json::to_value(
            validate_sentence(&valid_sentence_output(), selection).unwrap(),
        )
        .unwrap();
        assert_eq!(
            keys_of(&fresh),
            key_set(&["translation", "meaning", "structure", "writing", "tags"])
        );
        assert!(fresh["translation"]
            .as_str()
            .unwrap()
            .contains("尽管这种药被广泛处方"));
        assert!(fresh["meaning"].as_str().unwrap().contains("指出研究空白"));
    }

    // ---------------------------- word lookup (v0.6) ----------------------------

    fn lookup_request(word: &str, context: &str) -> WordLookupRequest {
        WordLookupRequest {
            request_id: "lookup-test-0001".to_string(),
            word: word.to_string(),
            context: context.to_string(),
        }
    }

    fn test_provider() -> ProviderRow {
        ProviderRow {
            id: "prov_chat".to_string(),
            role: "chat".to_string(),
            label: "测试模型".to_string(),
            base_url: "http://127.0.0.1:1".to_string(),
            model: "test-model".to_string(),
            key_ref: None,
            dimension: None,
            enabled: true,
            last_test_status: String::new(),
        }
    }

    #[test]
    fn lookup_request_validation_rejects_bad_inputs_with_structured_errors() {
        let cases: Vec<(WordLookupRequest, &str, &str)> = vec![
            (
                WordLookupRequest {
                    request_id: "abc".to_string(),
                    word: "hazard ratio".to_string(),
                    context: String::new(),
                },
                "invalid_request",
                "requestId 长度需为 8–80 个字符。",
            ),
            (lookup_request("   \n ", ""), "invalid_request", MSG_LOOKUP_WORD_REQUIRED),
            (
                lookup_request(&"w".repeat(MAX_LOOKUP_WORD_CHARS + 1), ""),
                "invalid_request",
                MSG_LOOKUP_WORD_TOO_LONG,
            ),
            (
                lookup_request("hazard ratio", &"c".repeat(MAX_LOOKUP_CONTEXT_CHARS + 1)),
                "invalid_request",
                MSG_LOOKUP_CONTEXT_TOO_LONG,
            ),
        ];
        for (request, expected_code, expected_message) in cases {
            let response = validate_lookup_request(&request).unwrap_err();
            assert!(!response.ok);
            assert!(response.word.is_none());
            let error = response.error.expect("error present");
            assert_eq!(error.code, expected_code);
            assert_eq!(error.message, expected_message);
        }

        // 边界值：8 字符 requestId、200 字词、2000 字上下文都通过；空白被折叠。
        let boundary = WordLookupRequest {
            request_id: "12345678".to_string(),
            word: format!("  {}  ", "w".repeat(MAX_LOOKUP_WORD_CHARS)),
            context: format!("  {}  ", "c".repeat(MAX_LOOKUP_CONTEXT_CHARS)),
        };
        let input = validate_lookup_request(&boundary).unwrap();
        assert_eq!(input.request_id, "12345678");
        assert_eq!(char_count(&input.word), MAX_LOOKUP_WORD_CHARS);
        assert_eq!(char_count(input.context.as_deref().unwrap()), MAX_LOOKUP_CONTEXT_CHARS);

        let empty_context = lookup_request("hazard ratio", "   ");
        assert!(validate_lookup_request(&empty_context).unwrap().context.is_none());

        let bad = validate_lookup_request(&lookup_request("", "")).unwrap_err();
        let serialized = serde_json::to_string(&bad).unwrap();
        assert!(serialized.contains("\"requestId\":\"lookup-test-0001\""));
        assert!(serialized.contains("\"word\":null"));
    }

    #[test]
    fn lookup_prompt_includes_word_context_limits_and_compact_schema() {
        let prompt = build_lookup_prompt(
            "hazard ratio",
            Some("Progression-free survival was compared using a hazard ratio."),
        );
        assert!(prompt.contains("<word>\nhazard ratio\n</word>"));
        assert!(prompt.contains(
            "<context>\nProgression-free survival was compared using a hazard ratio.\n</context>"
        ));
        assert!(prompt.contains("查词（lookup）"));
        assert!(prompt.contains("原样回显"));
        assert!(prompt.contains("1–2 句"));
        assert!(prompt.contains("不超过 120 字"));
        assert!(prompt.contains("不要堆砌英文释义、音标、词源"));
        assert!(prompt.contains("不要翻译整段上下文"));
        assert!(prompt.contains("只输出一个 JSON 对象"));
        assert!(prompt.contains(r#"{"word":{"term":"用户选中的词或短语","meaning":"中文释义"}}"#));
        // 只要求查词 schema，不携带 sentence/words 字段。
        assert!(!prompt.contains("struct") && !prompt.contains(r#""meaning":"中文解析""#));
        assert!(!prompt.contains(r#""words""#));

        let plain = build_lookup_prompt("confounded", None);
        assert!(plain.contains("<word>\nconfounded\n</word>"));
        assert!(!plain.contains("<context>"));
    }

    #[test]
    fn lookup_parses_fenced_and_prose_wrapped_json() {
        for content in [
            "{\"word\":{\"term\":\"hazard ratio\",\"meaning\":\"风险比，表示两组风险之比。\"}}",
            "```json\n{\"word\":{\"term\":\"hazard ratio\",\"meaning\":\"风险比，表示两组风险之比。\"}}\n```",
            "好的，结果如下：\n{\"word\":{\"term\":\"hazard ratio\",\"meaning\":\"风险比，表示两组风险之比。\"}}\n希望有帮助。",
        ] {
            let word = parse_and_validate_lookup(content, "hazard ratio").unwrap();
            assert_eq!(word.term, "hazard ratio");
            assert_eq!(word.meaning, "风险比，表示两组风险之比。");
        }
        let err = parse_and_validate_lookup("完全不是 JSON", "hazard ratio").unwrap_err();
        assert!(err[0].contains("JSON"), "{err:?}");
    }

    #[test]
    fn lookup_validation_requires_verbatim_echo_and_caps_meaning() {
        // 容忍大小写/空白/引号差异，但响应 term 总是回显用户选中的原文。
        let accepted = validate_lookup_word(
            &json!({"word": {"term": "  “Hazard   Ratio” ", "meaning": " 风险比，表示两组风险之比。 "}}),
            "hazard ratio",
        )
        .unwrap();
        assert_eq!(accepted.term, "hazard ratio");
        assert_eq!(accepted.meaning, "风险比，表示两组风险之比。");

        // 改写词形（如翻译/复数）→ 报错，触发重试。
        let errors = validate_lookup_word(
            &json!({"word": {"term": "风险比", "meaning": "风险比。"}}),
            "hazard ratio",
        )
        .unwrap_err();
        assert!(errors.iter().any(|error| error.contains("原样回显")), "{errors:?}");

        let errors = validate_lookup_word(
            &json!({"word": {"term": "hazard ratio", "meaning": "  "}}),
            "hazard ratio",
        )
        .unwrap_err();
        assert!(errors.iter().any(|error| error.contains("word.meaning 为空")), "{errors:?}");

        let long = "义".repeat(MAX_LOOKUP_MEANING_CHARS + 1);
        let errors = validate_lookup_word(
            &json!({"word": {"term": "hazard ratio", "meaning": long}}),
            "hazard ratio",
        )
        .unwrap_err();
        assert!(errors.iter().any(|error| error.contains("word.meaning 过长")), "{errors:?}");

        let errors = validate_lookup_word(
            &json!({"word": {"term": "", "meaning": "x"}}),
            "hazard ratio",
        )
        .unwrap_err();
        assert!(errors.iter().any(|error| error.contains("word.term 为空")), "{errors:?}");

        assert!(validate_lookup_word(&json!({"word": "hazard ratio"}), "hazard ratio").is_err());
        assert!(validate_lookup_word(&json!({"term": "hazard ratio", "meaning": "x"}), "hazard ratio").is_err());
        assert!(validate_lookup_word(&json!(["hazard ratio"]), "hazard ratio").is_err());

        // 边界：正好 120 字通过；首尾引号差异不算改写。
        let exact = "义".repeat(MAX_LOOKUP_MEANING_CHARS);
        let word = validate_lookup_word(
            &json!({"word": {"term": "\"hazard ratio\"", "meaning": exact}}),
            "hazard ratio",
        )
        .unwrap();
        assert_eq!(char_count(&word.meaning), MAX_LOOKUP_MEANING_CHARS);
    }

    #[test]
    fn lookup_retries_once_with_validation_feedback_then_succeeds() {
        let input = validate_lookup_request(&lookup_request("hazard ratio", "The hazard ratio was 0.72.")).unwrap();
        let mut calls: Vec<(String, u64)> = Vec::new();
        let response = run_lookup_loop(&input, |prompt, timeout_ms| -> Result<String, ProviderError> {
            calls.push((prompt.to_string(), timeout_ms));
            if calls.len() == 1 {
                Ok("{\"word\":{\"term\":\"风险比\",\"meaning\":\"风险之比。\"}}".to_string())
            } else {
                Ok("```json\n{\"word\":{\"term\":\"hazard ratio\",\"meaning\":\"风险比，表示相对风险。\"}}\n```".to_string())
            }
        });
        assert!(response.ok);
        assert_eq!(response.request_id, "lookup-test-0001");
        assert_eq!(response.word.as_ref().unwrap().term, "hazard ratio");
        assert_eq!(response.word.as_ref().unwrap().meaning, "风险比，表示相对风险。");
        assert!(response.error.is_none());
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].1, LOOKUP_TIMEOUT_MS);
        assert_eq!(calls[1].1, LOOKUP_TIMEOUT_MS);
        assert!(calls[0].0.contains("<context>\nThe hazard ratio was 0.72.\n</context>"));
        assert!(!calls[0].0.contains("上一次输出未通过校验"));
        assert!(calls[1].0.contains("上一次输出未通过校验"));
        assert!(calls[1].0.contains("word.term 必须原样回显"));
        assert!(calls[1].0.contains("<previous_response>"));
        assert!(calls[1].0.contains("风险比"));

        let value = serde_json::to_value(&response).unwrap();
        assert_eq!(keys_of(&value), key_set(&["ok", "requestId", "word", "error"]));
        assert_eq!(value["requestId"], "lookup-test-0001");
        assert_eq!(value["ok"], true);
        assert!(value["error"].is_null());
        assert_eq!(keys_of(&value["word"]), key_set(&["term", "meaning"]));
        assert_eq!(value["word"]["term"], "hazard ratio");
    }

    #[test]
    fn lookup_invalid_output_after_two_attempts_returns_friendly_error() {
        let input = validate_lookup_request(&lookup_request("hazard ratio", "")).unwrap();
        let mut calls = 0usize;
        let response = run_lookup_loop(&input, |_, _| -> Result<String, ProviderError> {
            calls += 1;
            Ok("not json at all".to_string())
        });
        assert_eq!(calls, MAX_MODEL_ATTEMPTS);
        assert!(!response.ok);
        assert_eq!(response.request_id, "lookup-test-0001");
        assert!(response.word.is_none());
        let error = response.error.clone().expect("error present");
        assert_eq!(error.code, "invalid_output");
        assert_eq!(error.message, MSG_LOOKUP_INVALID_OUTPUT);
        let value = serde_json::to_value(&response).unwrap();
        assert_eq!(keys_of(&value), key_set(&["ok", "requestId", "word", "error"]));
        assert!(value["word"].is_null());
    }

    #[test]
    fn lookup_maps_provider_errors_to_friendly_chinese_without_retry() {
        let input = validate_lookup_request(&lookup_request("hazard ratio", "")).unwrap();
        let cases = [
            ("timeout", "timeout", MSG_NETWORK),
            ("network_error", "network_error", MSG_NETWORK),
            ("auth_error", "auth_error", MSG_AUTH),
            ("rate_limited", "rate_limited", MSG_RATE_LIMITED),
            ("not_found", "model_unavailable", MSG_MODEL_UNAVAILABLE),
            ("provider_error", "provider_error", MSG_PROVIDER),
        ];
        for (class, expected_code, expected_message) in cases {
            let mut calls = 0usize;
            let response = run_lookup_loop(&input, |_, _| -> Result<String, ProviderError> {
                calls += 1;
                Err(ProviderError {
                    class: class.to_string(),
                    http_status: Some(500),
                    retryable: false,
                    provider_request_id: Some("req-raw-123".to_string()),
                    message: "raw upstream sk-secret".to_string(),
                })
            });
            assert_eq!(calls, 1, "provider error class {class} must not retry");
            assert!(!response.ok);
            assert!(response.word.is_none());
            let error = response.error.clone().unwrap();
            assert_eq!(error.code, expected_code);
            assert_eq!(error.message, expected_message);
            let serialized = serde_json::to_string(&response).unwrap();
            assert!(!serialized.contains("sk-secret"));
            assert!(!serialized.contains("raw upstream"));
            assert!(!serialized.contains("req-raw-123"));
        }
    }

    #[test]
    fn lookup_not_configured_and_internal_error_keep_contract() {
        let (conn, path) = temp_db("lookupnoprov");
        let request = lookup_request("hazard ratio", "The hazard ratio was 0.72.");
        let response = run_lookup(&conn, &request, None, None);
        assert!(!response.ok);
        assert_eq!(response.request_id, "lookup-test-0001");
        assert!(response.word.is_none());
        let error = response.error.unwrap();
        assert_eq!(error.code, "not_configured");
        assert_eq!(error.message, MSG_LOOKUP_NOT_CONFIGURED);

        // 有 provider 但没有可用密钥 → 同样的 not_configured，不调用模型。
        let provider = test_provider();
        let response = run_lookup(&conn, &request, Some(&provider), Some("   "));
        assert_eq!(response.error.unwrap().code, "not_configured");

        // 数据库不可用兜底仍回显 requestId。
        let fallback = lookup_internal_error(&WordLookupRequest {
            request_id: "lookup-db-fail-0001".to_string(),
            word: "x".to_string(),
            context: String::new(),
        });
        assert!(!fallback.ok);
        assert_eq!(fallback.request_id, "lookup-db-fail-0001");
        assert!(fallback.word.is_none());
        let error = fallback.error.unwrap();
        assert_eq!(error.code, "internal_error");
        assert_eq!(error.message, MSG_INTERNAL);

        // 请求级校验同样回显 requestId 与契约键。
        let bad = run_lookup(&conn, &lookup_request("", ""), None, None);
        let value = serde_json::to_value(&bad).unwrap();
        assert_eq!(keys_of(&value), key_set(&["ok", "requestId", "word", "error"]));
        assert_eq!(value["requestId"], "lookup-test-0001");
        assert_eq!(value["error"]["code"], "invalid_request");

        // 反序列化接受 camelCase 请求（Tauri 侧 JS 传参形状）。
        let parsed: WordLookupRequest = serde_json::from_value(json!({
            "requestId": "lookup-test-0001",
            "word": "hazard ratio",
            "context": "x"
        }))
        .unwrap();
        assert_eq!(parsed.request_id, "lookup-test-0001");
        assert_eq!(parsed.word, "hazard ratio");

        drop(conn);
        std::fs::remove_file(path).ok();
    }

    // 真实 API 冒烟（默认忽略；消耗少量 chat 费用）。用法：
    //   $env:RR_V08_LIVE_DB = '<work_dir>\research-reader.sqlite3'   # v07-user-data 的副本
    //   cargo test --offline --lib live_sentence_translation_smoke -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live_sentence_translation_smoke() {
        let db_path = std::path::PathBuf::from(
            std::env::var("RR_V08_LIVE_DB")
                .expect("set RR_V08_LIVE_DB to a copied v07-user-data sqlite path"),
        );
        let conn = Connection::open(&db_path).expect("open copied db");
        let doc_id: Option<String> = conn
            .query_row(
                "SELECT id FROM documents ORDER BY created_at LIMIT 1",
                [],
                |r| r.get(0),
            )
            .ok();
        let selection = "Many cancers remain refractory to immunotherapy, despite the emergence of transformative strategies, such as checkpoint blockade immunotherapy (1), chimeric antigen receptor (CAR) T cells (2), and T cell antigen receptor (TCR) engagers (3).";
        let request = CoachRequest {
            request_id: "live-coach-sentence-0001".to_string(),
            stage: "sentence".to_string(),
            selection_text: selection.to_string(),
            document_id: doc_id,
            neighbor_context: None,
        };
        let started = std::time::Instant::now();
        let response = run_coach_selection(&conn, &request);
        let elapsed_ms = started.elapsed().as_millis();
        println!(
            "COACH_LIVE ms={elapsed_ms} ok={} stage={} error={:?}",
            response.ok, response.stage, response.error
        );
        let sentence = response.sentence.as_ref().expect("sentence payload");
        println!(
            "COACH_LIVE translation_chars={} translation={}",
            char_count(&sentence.translation),
            sentence.translation
        );
        println!(
            "COACH_LIVE meaning_chars={} meaning={}",
            char_count(&sentence.meaning),
            sentence.meaning
        );
        println!("COACH_LIVE tags={:?}", sentence.tags);
        assert!(response.ok, "live sentence call failed: {:?}", response.error);
        assert!(!sentence.translation.trim().is_empty());
        assert!(char_count(&sentence.translation) <= MAX_SENTENCE_TRANSLATION_CHARS);
        assert!(!sentence.meaning.trim().is_empty());
        assert_ne!(sentence.translation.trim(), sentence.meaning.trim());
        assert!(
            sentence
                .translation
                .chars()
                .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)),
            "translation must contain Chinese"
        );
    }
}
