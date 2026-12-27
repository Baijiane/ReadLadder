//! Phase 5 vector gate: BLOB is the default vector store (no sqlite-vec default,
//! no sqlite-vec dependency). With no positive embedding provider the real
//! embedding/vector-retrieval gate is NOT_RUN and search remains FTS-only.
//! Job planning/confirmation and BLOB write/cosine query paths are implemented
//! for a future verified provider; tests use explicitly labelled mock vectors.
use crate::credentials;
use crate::reference;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;

pub fn embedding_provider(conn:&Connection)->Result<Option<credentials::ProviderRow>,String>{ credentials::get_provider(conn,"embedding") }
pub fn embedding_ready(conn:&Connection)->bool{ embedding_provider(conn).ok().flatten().is_some_and(|p|p.enabled&&p.last_test_status=="ready"&&!p.base_url.trim().is_empty()&&!p.model.trim().is_empty()) }
pub fn search_mode(conn:&Connection)->String{ if embedding_ready(conn){"fts_only_pending_real_embedding_job".into()}else{"fts_only".into()} }
pub fn vector_space_id(model:&str,dimension:i64)->String{ reference::sha256_hex(format!("blob-f32le|{model}|{dimension}").as_bytes()) }
pub fn encode_blob(v:&[f32])->Vec<u8>{ let mut b=Vec::with_capacity(v.len()*4); for x in v{b.extend_from_slice(&x.to_le_bytes());} b }
pub fn decode_blob(b:&[u8])->Result<Vec<f32>,String>{ if b.len()%4!=0{return Err("vector_blob_length_not_multiple_of_4".into());} Ok(b.chunks_exact(4).map(|c|f32::from_le_bytes([c[0],c[1],c[2],c[3]])).collect()) }
pub fn cosine(a:&[f32],b:&[f32])->Result<f64,String>{ if a.len()!=b.len()||a.is_empty(){return Err("dimension_mismatch".into());} let(mut dot,mut na,mut nb)=(0f64,0f64,0f64); for i in 0..a.len(){let x=a[i] as f64;let y=b[i] as f64;dot+=x*y;na+=x*x;nb+=y*y;} if na==0.0||nb==0.0{return Ok(0.0);} Ok(dot/(na.sqrt()*nb.sqrt())) }

/// BLOB write path. Enforces owner/scope invariants and real f32 little-endian
/// BLOB length = dimension*4. This function stores vectors; it does not call a
/// provider. Real embeddings require the not_run provider gate.
#[allow(clippy::too_many_arguments)]
pub fn store_embedding_blob(conn:&Connection, owner_type:&str, owner_id:&str, scope:&str, job_id:Option<&str>, space_id:&str, model:&str, dimension:i64, text_hash:&str, vector:&[f32])->Result<String,String>{
    let want=match scope{"reference_retrieval"=>"reference_item","fulltext_discovery"=>"document_block",_=>return Err("invalid_embedding_scope".into())};
    if owner_type!=want{return Err("embedding_owner_scope_mismatch".into());}
    if dimension<=0||vector.len() as i64!=dimension{return Err("embedding_dimension_mismatch".into());}
    if model.trim().is_empty()||space_id.trim().is_empty(){return Err("space_model_required".into());}
    if text_hash.len()!=64||!text_hash.chars().all(|c|c.is_ascii_hexdigit()){return Err("text_hash_sha256_required".into());}
    let exists:bool=match owner_type{"reference_item"=>conn.query_row("SELECT EXISTS(SELECT 1 FROM reference_items WHERE id=?1)",params![owner_id],|r|r.get(0)).map_err(|e|e.to_string())?,"document_block"=>conn.query_row("SELECT EXISTS(SELECT 1 FROM document_blocks WHERE id=?1)",params![owner_id],|r|r.get(0)).map_err(|e|e.to_string())?,_=>false};
    if !exists{return Err("embedding_owner_not_found".into());}
    let blob=encode_blob(vector); let id=format!("emb_{}",reference::sha256_hex(format!("{owner_type}|{owner_id}|{space_id}").as_bytes())[..24].to_string());
    conn.execute("INSERT INTO embeddings(id,owner_type,owner_id,scope,job_id,space_id,model,dimension,text_hash,vector_blob,status) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'active') ON CONFLICT(owner_type,owner_id,space_id) DO UPDATE SET scope=excluded.scope,job_id=excluded.job_id,model=excluded.model,dimension=excluded.dimension,text_hash=excluded.text_hash,vector_blob=excluded.vector_blob,status='active'",params![id,owner_type,owner_id,scope,job_id,space_id,model,dimension,text_hash,blob]).map_err(|e|e.to_string())?;
    Ok(id)
}

/// BLOB cosine query path (brute force; default store). Returns active reference
/// IDs filtered by current enabled state; no sqlite-vec and no synthetic vec.
pub fn cosine_reference_search(conn:&Connection,space_id:&str,query:&[f32],limit:usize)->Result<Vec<(String,f64)>,String>{
    if query.is_empty()||limit==0{return Ok(vec![]);}
    let mut st=conn.prepare("SELECT e.owner_id,e.vector_blob,e.dimension FROM embeddings e JOIN reference_items ri ON ri.id=e.owner_id WHERE e.scope='reference_retrieval' AND e.owner_type='reference_item' AND e.status='active' AND e.space_id=?1 AND ri.is_enabled=1").map_err(|e|e.to_string())?;
    let rows=st.query_map(params![space_id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Vec<u8>>(1)?,r.get::<_,i64>(2)?))).map_err(|e|e.to_string())?;
    let mut out=vec![]; for x in rows{let(id,b,dim)=x.map_err(|e|e.to_string())?; if dim as usize!=query.len(){continue;} let Ok(v)=decode_blob(&b) else{continue}; let sim=cosine(query,&v)?; out.push((id,sim));} out.sort_by(|a,b|b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal)); out.truncate(limit); Ok(out)
}

/// Advanced fulltext vectorization plan: default off; never creates a job or
/// performs network by itself. Estimates tokens heuristically (chars/4) and
/// reports cost unknown unless configured prices exist.
pub fn fulltext_vector_plan(conn:&Connection,document_id:&str)->Result<Value,String>{
    let exists:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM documents WHERE id=?1)",params![document_id],|r|r.get(0)).map_err(|e|e.to_string())?; if !exists{return Err("document_not_found".into());}
    let blocks:Vec<(String,String)>=conn.prepare("SELECT id,text FROM document_blocks WHERE document_id=?1 AND trim(text)<>'' AND kind NOT IN ('header','footer','header_footer') ORDER BY page_index,order_index").map_err(|e|e.to_string())?.query_map(params![document_id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|e|e.to_string())?.filter_map(Result::ok).collect();
    let total_chars:usize=blocks.iter().map(|(_,t)|t.chars().count()).sum(); let est=(total_chars+3)/4; let enabled=connection_setting_bool(conn,"fulltext_vector_enabled"); let ready=embedding_ready(conn); let within=blocks.len()<=1500 && !blocks.is_empty();
    let p=embedding_provider(conn).ok().flatten();
    Ok(json!({"document_id":document_id,"advanced_switch_enabled":enabled,"advanced_switch_default_off":true,"embedding_provider":p.as_ref().map(|x|json!({"role":x.role,"base_url":x.base_url,"model":x.model,"last_test_status":x.last_test_status,"enabled":x.enabled})),"embedding_provider_ready":ready,"search_mode":search_mode(conn),"block_count":blocks.len(),"total_chars":total_chars,"estimated_input_tokens":est,"estimate_method":"chars/4 heuristic, not provider tokenizer or billing","estimated_cost":"unknown","pricing":"no configured price; cost unknown","within_limit":within,"block_ids":blocks.iter().map(|(id,_)|id).collect::<Vec<_>>(),"can_confirm":ready&&within,"reason":if !ready{"embedding_provider_unsupported"}else if !within{"block_count_out_of_scope"}else if !enabled{"advanced_switch_off_waiting_user_confirmation"}else{"ready_for_job"}}))
}
fn connection_setting_bool(conn:&Connection,key:&str)->bool{ conn.query_row("SELECT value_json FROM app_settings WHERE key=?1",params![key],|r|r.get::<_,String>(0)).optional().ok().flatten().and_then(|s|serde_json::from_str::<Value>(&s).ok()).and_then(|v|v.as_bool()).unwrap_or(false) }

/// Confirm scope/token/acknowledgement and only then enable the advanced switch
/// and enqueue a queued fulltext job. With no positive embedding provider this
/// refuses BEFORE any job write/network and the switch stays off.
pub fn confirm_fulltext_vectorization(conn:&Connection,document_id:&str,expected_blocks:i64,expected_tokens:i64,acknowledged:bool)->Result<Value,String>{
    if !acknowledged{return Err("scope_and_token_acknowledgement_required".into());}
    let plan=fulltext_vector_plan(conn,document_id)?; let blocks=plan["block_count"].as_i64().unwrap_or(-1); let tokens=plan["estimated_input_tokens"].as_i64().unwrap_or(-1);
    if blocks!=expected_blocks||tokens!=expected_tokens{return Err("scope_confirmation_mismatch".into());}
    if !plan["embedding_provider_ready"].as_bool().unwrap_or(false){return Err("embedding_provider_unsupported: FTS-only remains; real embedding gate not_run".into());}
    if !plan["within_limit"].as_bool().unwrap_or(false){return Err("fulltext_block_count_out_of_scope".into());}
    let p=embedding_provider(conn)?.ok_or_else(||"embedding_provider_missing".to_string())?; let dim=p.dimension.unwrap_or(0); if dim<=0{return Err("embedding_dimension_must_be_verified_before_enqueue".into());}
    let space=vector_space_id(&p.model,dim); let ids=plan["block_ids"].as_array().cloned().unwrap_or_default(); let job=format!("job_{}",reference::sha256_hex(format!("{document_id}|{}|{space}",reference::sha256_hex(serde_json::to_string(&ids).unwrap_or_default().as_bytes())).as_bytes())[..24].to_string());
    conn.execute("INSERT INTO embedding_jobs(id,scope,document_id,space_id,target_json,status,total_items,estimated_input_tokens,confirmed_at,created_at) VALUES(?1,'fulltext_discovery',?2,?3,?4,'queued',?5,?6,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(id) DO NOTHING",params![job,document_id,space,serde_json::to_string(&json!({"block_ids":ids})).unwrap_or_default(),blocks,tokens]).map_err(|e|e.to_string())?;
    conn.execute("INSERT INTO app_settings(key,value_json,updated_at) VALUES('fulltext_vector_enabled','true',strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(key) DO UPDATE SET value_json='true',updated_at=excluded.updated_at",[]).map_err(|e|e.to_string())?;
    let _ = HashMap::<String,String>::new();
    Ok(json!({"confirmed":true,"job_id":job,"scope":"fulltext_discovery","status":"queued","total_items":blocks,"estimated_input_tokens":tokens,"actual_input_tokens":null,"cost":"unknown","space_id":space,"note":"Queued only; real embedding calls/vector discovery gate not_run without a positive provider. Job execution is not automatic on startup."}))
}
