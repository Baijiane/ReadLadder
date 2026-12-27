//! P2-BYK: OpenAI-compatible provider connection tests and chat completion.
//! Secrets are resolved from the OS credential store only; they are never
//! written to SQLite, returned to the frontend, logged, or put in error text.

use crate::credentials::{credential_target, default_store, get_provider, CredentialStore, ProviderRow};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestResult {
    pub role: String,
    pub status: String,
    pub http_status: Option<u16>,
    pub latency_ms: i64,
    pub endpoint: String,
    pub model: String,
    pub detail: String,
    pub provider_request_id: Option<String>,
    pub secret_value_returned: bool,
    #[serde(default)] pub input_tokens: Option<i64>,
    #[serde(default)] pub output_tokens: Option<i64>,
    #[serde(default)] pub provider_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderError {
    pub class: String,
    pub http_status: Option<u16>,
    pub retryable: bool,
    pub provider_request_id: Option<String>,
    pub message: String,
}
impl ProviderError {
    fn new(class: &str, status: Option<u16>, message: impl Into<String>) -> Self {
        Self { class: class.into(), http_status: status, retryable: false, provider_request_id: None, message: message.into().chars().take(240).collect() }
    }
    pub fn to_json(&self) -> Value {
        json!({"class": self.class, "http_status": self.http_status, "retryable": self.retryable,
            "provider_request_id": self.provider_request_id, "message": self.message})
    }
}
impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}{}", self.class, if self.message.is_empty() { "" } else { " " }, self.message)
    }
}
impl std::error::Error for ProviderError {}

#[derive(Debug, Clone)]
pub struct ChatResponse {
    pub content: String,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub latency_ms: i64,
    pub provider_request_id: Option<String>,
}

pub fn endpoint_for(base_url: &str, kind: &str) -> String {
    let b = base_url.trim().trim_end_matches('/');
    let suffix = if kind == "embedding" { "/embeddings" } else { "/chat/completions" };
    if b.ends_with(suffix) { b.to_string() } else { format!("{b}{suffix}") }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

fn client(timeout: Duration) -> Result<reqwest::blocking::Client, ProviderError> {
    reqwest::blocking::Client::builder().timeout(timeout).connect_timeout(timeout)
        .user_agent("ResearchReader/0.1 Phase2").build()
        .map_err(|e| ProviderError::new("network_error", None, format!("client_build: {e}")))
}

fn classify_status(status: u16, body: &str, role: &str) -> String {
    match status {
        200..=299 => "ready".into(),
        401 | 403 => "auth_error".into(),
        429 => "rate_limited".into(),
        400 | 404 | 405 | 422 => {
            let low = body.to_lowercase();
            if role == "embedding" || low.contains("embedding") || low.contains("unsupported") || low.contains("not support") { "unsupported".into() }
            else { "not_found".into() }
        }
        500..=599 => "network_error".into(),
        _ => "network_error".into(),
    }
}

fn resolve_secret(key_ref: Option<&str>) -> Result<Option<(String, String)>, ProviderError> {
    let Some(k) = key_ref.filter(|s| !s.trim().is_empty()) else { return Ok(None); };
    let mut store = default_store();
    let target = credential_target(k);
    let secret = store.get_secret(&target).map_err(|e| ProviderError::new("network_error", None, format!("credential_store: {e}")))?;
    Ok(secret.map(|s| (k.to_string(), s)))
}

/// Test a configured provider. Persists only `last_test_status`/`last_tested_at`.
/// Never returns or logs the secret.
pub fn test_provider_with_timeout(conn: &Connection, role: &str, timeout: Duration) -> Result<ProviderTestResult, String> {
    let provider = get_provider(conn, role)?.ok_or_else(|| "provider_not_configured".to_string())?;
    let endpoint = endpoint_for(&provider.base_url, role);
    let started = Instant::now();
    let mut result = ProviderTestResult {
        role: role.to_string(), status: "not_configured".into(), http_status: None,
        latency_ms: 0, endpoint: endpoint.clone(), model: provider.model.clone(), detail: String::new(),
        provider_request_id: None, secret_value_returned: false,
        input_tokens: None, output_tokens: None, provider_message: None,
    };
    let Some((_kref, secret)) = resolve_secret(provider.key_ref.as_deref()).map_err(|e| e.to_string())? else {
        result.detail = "no credential stored for key_ref".into();
        persist_status(conn, role, &result.status)?;
        result.latency_ms = started.elapsed().as_millis() as i64;
        return Ok(result);
    };
    if provider.role == "embedding" && provider.dimension.is_none() {
        result.status = "dimension_error".into(); result.detail = "embedding dimension is required".into();
        persist_status(conn, role, &result.status)?; result.latency_ms = started.elapsed().as_millis() as i64;
        return Ok(result);
    }
    let c = client(timeout).map_err(|e| e.to_string())?;
    let body = if provider.role == "embedding" {
        let mut b = json!({"model": provider.model, "input": ["Research reading workbench embedding probe"]});
        if let Some(d) = provider.dimension { b["dimensions"] = json!(d); }
        b
    } else {
        // 128 tokens leaves room for reasoning-style models to emit a final
        // content block after their reasoning; with 8 tokens the connection
        // probe saw HTTP 200 + finish_reason=length and empty content, which
        // is a connectivity success but not a usable content response.
        json!({"model": provider.model, "messages": [{"role":"user","content":"Reply with the single word: pong"}], "max_tokens": 128, "temperature": 0, "stream": false})
    };
    let response = c.post(&endpoint).bearer_auth(&secret).json(&body).send();
    match response {
        Err(e) => {
            result.status = if e.is_timeout() { "network_error".into() } else { "network_error".into() };
            result.detail = if e.is_timeout() { "timeout".into() } else { format!("request_failed: {}", e.without_url()) };
        }
        Ok(resp) => {
            let status = resp.status().as_u16();
            result.http_status = Some(status);
            result.provider_request_id = resp.headers().get("x-request-id").or_else(|| resp.headers().get("request-id")).and_then(|v| v.to_str().ok()).map(str::to_string);
            let text = resp.text().unwrap_or_default();
            if !(200..=299).contains(&status) {
                result.status = classify_status(status, &text, role);
                result.detail = format!("http_{status}");
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    if let Some(m) = v.pointer("/error/message").and_then(Value::as_str) {
                        result.provider_message = Some(m.chars().take(240).collect());
                    }
                }
            } else {
                let parsed: Result<Value, _> = serde_json::from_str(&text);
                match parsed {
                    Err(_) => { result.status = "network_error".into(); result.detail = "invalid_json_response".into(); }
                    Ok(v) => {
                        if result.provider_request_id.is_none() { result.provider_request_id = v.get("id").and_then(Value::as_str).map(str::to_string); }
                        result.input_tokens = v.pointer("/usage/prompt_tokens").and_then(Value::as_i64);
                        result.output_tokens = v.pointer("/usage/completion_tokens").and_then(Value::as_i64);
                        if role == "embedding" {
                            let dims = v.pointer("/data/0/embedding").and_then(Value::as_array).map(|a| a.len());
                            let expected = provider.dimension.map(|d| d as usize);
                            if dims.is_none() {
                                result.status = "unsupported".into(); result.detail = "response_missing_embedding".into();
                            } else if expected.is_some_and(|e| e != dims.unwrap_or(0)) {
                                result.status = "dimension_error".into();
                                result.detail = format!("embedding_dimension={} expected={}", dims.unwrap_or(0), expected.unwrap_or(0));
                            } else { result.status = "ready".into(); result.detail = format!("embedding_dimension={}", dims.unwrap_or(0)); }
                        } else {
                            let content = v.pointer("/choices/0/message/content").and_then(Value::as_str).unwrap_or("");
                            if content.trim().is_empty() { result.status = "network_error".into(); result.detail = "response_missing_chat_content".into(); }
                            else { result.status = "ready".into(); result.detail = "chat_ok".into(); }
                        }
                    }
                }
            }
        }
    }
    result.latency_ms = started.elapsed().as_millis() as i64;
    persist_status(conn, role, &result.status)?;
    Ok(result)
}

fn persist_status(conn: &Connection, role: &str, status: &str) -> Result<(), String> {
    conn.execute("UPDATE model_providers SET last_test_status=?1, last_tested_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE role=?2", params![status, role]).map_err(|e| e.to_string())?;
    Ok(())
}

fn blocking_chat(provider: &ProviderRow, secret: &str, prompt: &str, timeout_ms: u64) -> Result<ChatResponse, ProviderError> {
    let endpoint = endpoint_for(&provider.base_url, "chat");
    let c = client(Duration::from_millis(timeout_ms))?;
    let started = Instant::now();
    // 4096 leaves room for reasoning-style models to finish reasoning and then
    // emit the complete retrieval_curation JSON (observed deepseek-flash needs
    // more than 8 tokens for a content block; 1800 was uncertain for JSON).
    let body = json!({"model": provider.model, "messages": [{"role": "user", "content": prompt}], "max_tokens": 4096, "temperature": 0, "stream": false});
    let resp = c.post(&endpoint).bearer_auth(secret).json(&body).send().map_err(|e| {
        if e.is_timeout() { ProviderError::new("timeout", None, "provider request timed out") }
        else { ProviderError::new("network_error", None, format!("request_failed: {}", e.without_url())) }
    })?;
    let status = resp.status().as_u16();
    let provider_request_id = resp.headers().get("x-request-id").or_else(|| resp.headers().get("request-id")).and_then(|v| v.to_str().ok()).map(str::to_string);
    let text = resp.text().map_err(|e| ProviderError::new("network_error", Some(status), e.to_string()))?;
    let latency_ms = started.elapsed().as_millis() as i64;
    if !(200..=299).contains(&status) {
        let low = text.to_lowercase();
        let class = if status == 401 || status == 403 { "auth_error" }
            else if status == 429 { "rate_limited" }
            else if status == 404 { "not_found" }
            else if status == 400 && (low.contains("schema") || low.contains("json")) { "parse_error" }
            else if status >= 500 { "network_error" }
            else { "provider_error" };
        let provider_message = serde_json::from_str::<Value>(&text).ok().and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(|s| s.chars().take(220).collect::<String>()));
        let mut e = ProviderError::new(class, Some(status), if class == "parse_error" { "provider rejected request format".into() } else { match &provider_message { Some(m) => format!("provider HTTP {status}: {m}"), None => format!("provider HTTP {status}") } });
        e.provider_request_id = provider_request_id; return Err(e);
    }
    let v: Value = serde_json::from_str(&text).map_err(|_| ProviderError::new("parse_error", Some(status), "provider response is not valid JSON"))?;
    let content = v.pointer("/choices/0/message/content").and_then(Value::as_str).map(str::to_string)
        .ok_or_else(|| ProviderError::new("parse_error", Some(status), "provider response missing choices[0].message.content"))?;
    let input_tokens = v.pointer("/usage/prompt_tokens").and_then(Value::as_i64);
    let output_tokens = v.pointer("/usage/completion_tokens").and_then(Value::as_i64);
    let provider_request_id = provider_request_id.or_else(|| v.get("id").and_then(Value::as_str).map(str::to_string));
    Ok(ChatResponse { content, input_tokens, output_tokens, latency_ms, provider_request_id })
}

/// Chat completion with cooperative cancellation. A transport operation is
/// attempted at most once; timeout/cancel/error is returned to the caller and
/// never automatically retried here.
pub fn chat_completion(provider: &ProviderRow, secret: &str, prompt: &str, timeout_ms: u64, cancel: Option<&Arc<AtomicBool>>) -> Result<ChatResponse, ProviderError> {
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) { return Err(ProviderError::new("cancelled", None, "cancelled before request")); }
    let provider = provider.clone(); let secret = secret.to_string(); let prompt = prompt.to_string();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || { let _ = tx.send(blocking_chat(&provider, &secret, &prompt, timeout_ms)); });
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(result) => {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) { return Err(ProviderError::new("cancelled", None, "cancelled after response")); }
                return result;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) { return Err(ProviderError::new("cancelled", None, "cancelled by user")); }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(ProviderError::new("network_error", None, "provider worker disconnected")),
        }
    }
}

pub fn store_provider_secret(key_ref: &str, secret: &str) -> Result<(), String> {
    if key_ref.trim().is_empty() { return Err("key_ref_required".into()); }
    if secret.is_empty() { return Err("secret_empty".into()); }
    let mut store = default_store();
    store.set_secret(&credential_target(key_ref), secret).map_err(|e| e.to_string())
}

pub fn provider_secret_present(key_ref: &str) -> Result<bool, String> {
    let mut store = default_store();
    match store.get_secret(&credential_target(key_ref)) { Ok(v) => Ok(v.is_some()), Err(e) => Err(e.to_string()) }
}

pub fn read_provider_secret(key_ref: &str) -> Result<Option<String>, String> {
    let mut store = default_store();
    store.get_secret(&credential_target(key_ref)).map_err(|e| e.to_string())
}

/// Save config + optional new secret. Secret is stored only in the OS vault;
/// returned ProviderRow never includes secret material.
pub fn save_provider_with_secret(conn: &Connection, config: &crate::credentials::ProviderConfig, secret: Option<&str>) -> Result<ProviderRow, String> {
    if let Some(s) = secret {
        if !s.is_empty() {
            let k = config.key_ref.as_deref().filter(|x| !x.trim().is_empty()).ok_or_else(|| "key_ref_required_for_secret".to_string())?;
            store_provider_secret(k, s)?;
        }
    }
    crate::credentials::configure_provider(conn, config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_join_and_classification() {
        assert_eq!(endpoint_for("https://api.deepseek.com", "chat"), "https://api.deepseek.com/chat/completions");
        assert_eq!(endpoint_for("http://127.0.0.1:9/", "embedding"), "http://127.0.0.1:9/embeddings");
        assert_eq!(endpoint_for("http://x/chat/completions", "chat"), "http://x/chat/completions");
        assert_eq!(classify_status(401, "", "chat"), "auth_error");
        assert_eq!(classify_status(404, "embedding not supported", "embedding"), "unsupported");
        assert_eq!(classify_status(429, "", "chat"), "rate_limited");
        assert_eq!(classify_status(200, "", "chat"), "ready");
    }
}
