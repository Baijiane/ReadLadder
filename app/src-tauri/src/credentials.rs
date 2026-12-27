//! P1-08: credential-store abstraction + OS credential-manager adapter.
//!
//! Only an opaque `key_ref` is stored in SQLite. Secrets live in the credential
//! store (or an in-memory mock for tests/evidence); there is no `api_key` column.
//! No provider HTTP request is made by this module.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const CREDENTIAL_PREFIX: &str = "ResearchReader:p1:";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialError {
    Unavailable(String),
    NotFound,
    Os(String),
}
impl std::fmt::Display for CredentialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self { Self::Unavailable(s) => write!(f, "credential_unavailable:{s}"),
            Self::NotFound => write!(f, "credential_not_found"), Self::Os(s) => write!(f, "credential_os:{s}") }
    }
}
impl std::error::Error for CredentialError {}

pub trait CredentialStore {
    fn set_secret(&mut self, target: &str, secret: &str) -> Result<(), CredentialError>;
    fn get_secret(&mut self, target: &str) -> Result<Option<String>, CredentialError>;
    fn delete_secret(&mut self, target: &str) -> Result<(), CredentialError>;
}

/// In-memory mock. `call_log` records only action + target, never secret bytes.
#[derive(Debug, Default)]
pub struct MockCredentialStore {
    secrets: HashMap<String, String>,
    pub call_log: Vec<String>,
}
impl MockCredentialStore {
    pub fn new() -> Self { Self::default() }
    pub fn contain_secret(&self, needle: &str) -> bool {
        self.call_log.iter().any(|x| x.contains(needle))
    }
}
impl CredentialStore for MockCredentialStore {
    fn set_secret(&mut self, target: &str, secret: &str) -> Result<(), CredentialError> {
        self.call_log.push(format!("set:{target}"));
        self.secrets.insert(target.to_string(), secret.to_string());
        Ok(())
    }
    fn get_secret(&mut self, target: &str) -> Result<Option<String>, CredentialError> {
        self.call_log.push(format!("get:{target}"));
        Ok(self.secrets.get(target).cloned())
    }
    fn delete_secret(&mut self, target: &str) -> Result<(), CredentialError> {
        self.call_log.push(format!("delete:{target}"));
        self.secrets.remove(target);
        Ok(())
    }
}

/// Windows Credential Manager (generic credential, local machine persistence).
/// Implements the same trait as the mock; never logs the secret.
#[cfg(windows)]
#[derive(Debug, Default)]
pub struct WindowsCredentialManagerStore;

#[cfg(windows)]
mod os_impl {
    use super::{CredentialError, CredentialStore};
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

    impl CredentialStore for super::WindowsCredentialManagerStore {
        fn set_secret(&mut self, target: &str, secret: &str) -> Result<(), CredentialError> {
            let mut target_w = wide(target);
            let mut blob: Vec<u8> = secret.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
            let mut cred = CREDENTIALW {
                Flags: 0, Type: CRED_TYPE_GENERIC,
                TargetName: target_w.as_mut_ptr(), Comment: std::ptr::null_mut(),
                LastWritten: Default::default(), CredentialBlobSize: blob.len() as u32,
                CredentialBlob: blob.as_mut_ptr(), Persist: CRED_PERSIST_LOCAL_MACHINE,
                AttributeCount: 0, Attributes: std::ptr::null_mut(),
                TargetAlias: std::ptr::null_mut(), UserName: std::ptr::null_mut(),
            };
            let ok = unsafe { CredWriteW(&mut cred, 0) };
            if ok != 0 { Ok(()) } else { Err(CredentialError::Os(format!("CredWriteW error {}", unsafe { GetLastError() }))) }
        }

        fn get_secret(&mut self, target: &str) -> Result<Option<String>, CredentialError> {
            let target_w = wide(target);
            let mut ptr: *mut CREDENTIALW = std::ptr::null_mut();
            let ok = unsafe { CredReadW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) };
            if ok == 0 {
                let code = unsafe { GetLastError() };
                return if code == ERROR_NOT_FOUND { Ok(None) } else { Err(CredentialError::Os(format!("CredReadW error {code}"))) };
            }
            if ptr.is_null() { return Err(CredentialError::Os("CredReadW returned null".into())); }
            let cred = unsafe { &*ptr };
            let bytes = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 { &[][..] }
                else { unsafe { std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize) } };
            let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            let s = String::from_utf16_lossy(&units);
            unsafe { CredFree(ptr as *const std::ffi::c_void) };
            Ok(Some(s))
        }

        fn delete_secret(&mut self, target: &str) -> Result<(), CredentialError> {
            let target_w = wide(target);
            let ok = unsafe { CredDeleteW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0) };
            if ok != 0 { return Ok(()); }
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND { Ok(()) } else { Err(CredentialError::Os(format!("CredDeleteW error {code}"))) }
        }
    }
}

pub fn credential_target(key_ref: &str) -> String { format!("{CREDENTIAL_PREFIX}{key_ref}") }

/// Select the OS store on Windows and the mock elsewhere. Callers may inject
/// any CredentialStore (tests/evidence use `MockCredentialStore`).
pub fn default_store() -> Box<dyn CredentialStore> {
    #[cfg(windows)] { Box::new(WindowsCredentialManagerStore) }
    #[cfg(not(windows))] { Box::new(MockCredentialStore::new()) }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub role: String,
    pub label: String,
    pub base_url: String,
    pub model: String,
    pub key_ref: Option<String>,
    pub dimension: Option<i64>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRow {
    pub id: String, pub role: String, pub label: String, pub base_url: String, pub model: String,
    pub key_ref: Option<String>, pub dimension: Option<i64>, pub enabled: bool,
    pub last_test_status: String,
}

pub fn configure_provider(conn: &Connection, cfg: &ProviderConfig) -> Result<ProviderRow, String> {
    if cfg.role != "chat" && cfg.role != "embedding" { return Err("invalid_role".into()); }
    if cfg.label.trim().is_empty() || cfg.base_url.trim().is_empty() || cfg.model.trim().is_empty() {
        return Err("provider_fields_required".into());
    }
    if cfg.role == "embedding" && cfg.dimension.is_some_and(|d| d <= 0) { return Err("invalid_dimension".into()); }
    if cfg.key_ref.as_deref().is_some_and(|s| s.trim().is_empty()) { return Err("empty_key_ref".into()); }
    let id = format!("prov_{}", cfg.role);
    conn.execute(
        "INSERT INTO model_providers(id,role,label,base_url,model,key_ref,dimension,enabled)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
         ON CONFLICT(role) DO UPDATE SET label=excluded.label,base_url=excluded.base_url,model=excluded.model,
           key_ref=excluded.key_ref,dimension=excluded.dimension,enabled=excluded.enabled,
           updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        params![id, cfg.role, cfg.label, cfg.base_url, cfg.model, cfg.key_ref, cfg.dimension, if cfg.enabled {1} else {0}],
    ).map_err(|e| e.to_string())?;
    get_provider(conn, &cfg.role)?.ok_or_else(|| "provider_missing".to_string())
}

pub fn get_provider(conn: &Connection, role: &str) -> Result<Option<ProviderRow>, String> {
    conn.query_row(
        "SELECT id,role,label,base_url,model,key_ref,dimension,enabled,last_test_status FROM model_providers WHERE role=?1",
        params![role],
        |r| Ok(ProviderRow { id:r.get(0)?, role:r.get(1)?, label:r.get(2)?, base_url:r.get(3)?,
            model:r.get(4)?, key_ref:r.get(5)?, dimension:r.get(6)?, enabled:r.get::<_,i64>(7)? != 0,
            last_test_status:r.get(8)? }),
    ).optional().map_err(|e| e.to_string())
}

pub fn list_providers(conn: &Connection) -> Result<Vec<ProviderRow>, String> {
    let mut st = conn.prepare("SELECT id,role,label,base_url,model,key_ref,dimension,enabled,last_test_status FROM model_providers ORDER BY role").map_err(|e| e.to_string())?;
    let rows = st.query_map([], |r| Ok(ProviderRow { id:r.get(0)?, role:r.get(1)?, label:r.get(2)?, base_url:r.get(3)?,
        model:r.get(4)?, key_ref:r.get(5)?, dimension:r.get(6)?, enabled:r.get::<_,i64>(7)? != 0, last_test_status:r.get(8)? }))
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityPlan {
    pub chat_ready: bool,
    pub embedding_ready: bool,
    pub retrieval_mode: String,
    pub vector_search_enabled: bool,
}

/// Phase 1 never enables vector search: configuring chat alone (or chat +
/// embedding) keeps retrieval `fts_only`. Embedding readiness is reported
/// independently; no vector backend or default sqlite-vec is selected.
pub fn capability_plan(conn: &Connection) -> Result<CapabilityPlan, String> {
    let chat = get_provider(conn, "chat")?;
    let emb = get_provider(conn, "embedding")?;
    let chat_ready = chat.as_ref().is_some_and(|p| p.enabled && p.key_ref.as_deref().is_some_and(|k| !k.trim().is_empty()));
    let embedding_ready = emb.as_ref().is_some_and(|p| p.enabled && p.key_ref.as_deref().is_some_and(|k| !k.trim().is_empty()) && p.dimension.is_some_and(|d| d > 0));
    Ok(CapabilityPlan { chat_ready, embedding_ready, retrieval_mode: "fts_only".into(), vector_search_enabled: false })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    #[test]
    fn mock_store_roundtrip_does_not_log_secret() {
        let mut s = MockCredentialStore::new();
        s.set_secret("t1", "synthetic-secret-value").unwrap();
        assert_eq!(s.get_secret("t1").unwrap().as_deref(), Some("synthetic-secret-value"));
        assert!(!s.contain_secret("synthetic-secret-value"));
        s.delete_secret("t1").unwrap();
        assert_eq!(s.get_secret("t1").unwrap(), None);
        assert!(s.call_log.iter().all(|x| !x.contains("synthetic-secret-value")));
    }

    fn db() -> (Connection, std::path::PathBuf) {
        let dir = std::env::temp_dir();
        let p = dir.join(format!("rr_p1_08_{}.sqlite", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let (c, _) = db::open_and_migrate(&p, &dir.join("rr_p1_08_backups")).unwrap();
        (c, p)
    }

    #[test]
    fn provider_roles_and_key_refs_are_independent_and_no_api_key_column() {
        let (c, p) = db();
        let columns: Vec<String> = c.prepare("PRAGMA table_info(model_providers)").unwrap()
            .query_map([], |r| r.get::<_, String>(1)).unwrap().map(|r| r.unwrap()).collect();
        assert!(!columns.iter().any(|c| c == "api_key" || c == "api_key_encrypted"));
        let chat = ProviderConfig { role:"chat".into(), label:"Chat".into(), base_url:"https://example.invalid".into(),
            model:"mock-chat".into(), key_ref:Some("chat_ref".into()), dimension:None, enabled:true };
        configure_provider(&c, &chat).unwrap();
        let plan = capability_plan(&c).unwrap();
        assert!(plan.chat_ready); assert!(!plan.embedding_ready);
        assert_eq!(plan.retrieval_mode, "fts_only"); assert!(!plan.vector_search_enabled);
        let emb = ProviderConfig { role:"embedding".into(), label:"Embed".into(), base_url:"https://example.invalid".into(),
            model:"mock-embed".into(), key_ref:Some("embed_ref".into()), dimension:Some(16), enabled:true };
        configure_provider(&c, &emb).unwrap();
        let row = get_provider(&c, "embedding").unwrap().unwrap();
        assert_eq!(row.key_ref.as_deref(), Some("embed_ref"));
        assert_eq!(get_provider(&c, "chat").unwrap().unwrap().key_ref.as_deref(), Some("chat_ref"));
        let plan2 = capability_plan(&c).unwrap();
        assert!(plan2.chat_ready && plan2.embedding_ready);
        assert_eq!(plan2.retrieval_mode, "fts_only");
        assert!(!plan2.vector_search_enabled);
        drop(c); std::fs::remove_file(p).ok();
    }

    #[test]
    fn default_os_store_interface_is_available() {
        let mut store = default_store();
        // No read/write against the real OS vault in unit tests: just prove the
        // trait object exists; evidence binary performs a synthetic roundtrip.
        let _ = store.get_secret("ResearchReader:p1:__unit_probe_nonexistent__");
    }
}
