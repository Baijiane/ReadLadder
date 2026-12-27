//! Phase 5 support profile / fade-out rule v1. Derived on demand from
//! learning_events + completed sessions + postread final; no score/level table
//! and no self-check answer input. Rebuildable and explainable.
use crate::sessions::{self, EventInput};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub const PROFILE_RULE_VERSION: &str = "support-profile-v1";
const REQUIRED: i64 = 2;

#[derive(Clone)] struct Done { id:String, document_id:String, mode:String, ended_at:String, goal:String }
fn valid_session(conn:&Connection,s:&Done)->Result<Option<&'static str>,String>{
    if s.goal.trim().is_empty(){return Ok(None);}
    let fin:Option<String>=conn.query_row("SELECT content FROM postread_outputs WHERE session_id=?1 AND status='final'",params![s.id],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
    if !fin.is_some_and(|c|!c.trim().is_empty()){return Ok(None);}
    let mut st=conn.prepare("SELECT rowid,event_type FROM learning_events WHERE session_id=?1 ORDER BY rowid").map_err(|e|e.to_string())?;
    let ev=st.query_map(params![s.id],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).map_err(|e|e.to_string())?.filter_map(Result::ok).collect::<Vec<_>>();
    let mut first_attempt:Option<(i64,&'static str)>=None;
    let mut first_help:Option<i64>=None;
    for (rid,t) in ev{
        match t.as_str(){
            "guess_saved"|"paragraph_labeled"|"output_saved"=>{ if first_attempt.is_none(){first_attempt=Some((rid,match t.as_str(){"guess_saved"=>"guess_saved","paragraph_labeled"=>"paragraph_labeled",_=>"output_saved"}));} },
            "hint_triggered"|"layer_opened"|"comparison_requested"=>{ if first_help.is_none(){first_help=Some(rid);} },
            _=>{}
        }
    }
    Ok(match (first_attempt,first_help){(Some((a,t)),Some(h)) if a<h=>Some(t),(Some((_,t)),None)=>Some(t),_=>None})
}

pub fn analyze_profile(conn:&Connection, record_shown:bool)->Result<Value,String>{
    let mut st=conn.prepare("SELECT id,document_id,current_mode,ended_at,goal_text FROM reading_sessions WHERE status='completed' ORDER BY ended_at, rowid").map_err(|e|e.to_string())?;
    let done=st.query_map([],|r|Ok(Done{id:r.get(0)?,document_id:r.get(1)?,mode:r.get(2)?,ended_at:r.get::<_,Option<String>>(3)?.unwrap_or_default(),goal:r.get(4)?})).map_err(|e|e.to_string())?.filter_map(Result::ok).collect::<Vec<_>>();
    let completed_count=done.len() as i64;
    let next_setting=sessions::next_session_mode(conn).map_err(|e|e.to_string())?;
    if done.is_empty(){return Ok(json!({"rule_version":PROFILE_RULE_VERSION,"available":false,"suggested_mode":null,"from_mode":null,"consecutive_valid_sessions":0,"required_consecutive":REQUIRED,"completed_count":0,"next_session_mode":next_setting,"basis_sessions":[],"basis_summary":"还没有已完成会话；先完成目标 + 读后定稿。","reason":"no_completed_sessions","cooldown_remaining":0,"accepted_pending":false}));}
    let latest=done.last().unwrap(); let mode=latest.mode.clone();
    let mut count=0i64; let mut basis:Vec<Value>=vec![];
    for s in done.iter().rev(){ if s.mode!=mode{break;} match valid_session(conn,s)?{Some(t)=>{count+=1;basis.push(json!({"session_id":s.id,"mode":s.mode,"attempt_event":t,"document_id":s.document_id}));},None=>break} }
    let candidate=match mode.as_str(){"learning"=>Some("checking"),"checking"=>Some("independent"),_=>None};
    let mut available=false; let mut reason="not_enough_valid_sessions".to_string(); let mut cooldown=0i64; let mut accepted_pending=false;
    if let Some(next)=candidate {
        if count>=REQUIRED {
            if next_setting==next { accepted_pending=true; reason="accepted_pending_next_session".into(); }
            else {
                // Find latest decline of this suggested transition and count completed sessions since.
                let mut ds=conn.prepare("SELECT payload_json FROM learning_events WHERE event_type='mode_suggestion_declined' ORDER BY rowid DESC").map_err(|e|e.to_string())?;
                let rows=ds.query_map([],|r|r.get::<_,String>(0)).map_err(|e|e.to_string())?;
                let mut declined_at_count:Option<i64>=None;
                for x in rows.flatten(){ if let Ok(v)=serde_json::from_str::<Value>(&x){ if v.get("suggested_mode").and_then(Value::as_str)==Some(next){ declined_at_count=v.get("completed_count").and_then(Value::as_i64); break; } } }
                if let Some(c)=declined_at_count { let since=completed_count-c; if since<REQUIRED {cooldown=REQUIRED-since; reason="declined_cooldown".into();} else {available=true;reason="ready".into();} } else {available=true;reason="ready".into();}
            }
        }
    } else { reason="independent_no_higher_mode".into(); }
    let basis_summary=if available { format!("最近 {count} 次 {mode} 模式完成会话都有非空目标/读后定稿，且在 AI 提示或对照前先写下了自己的尝试（猜测/段落标签/读后草稿）。规则只统计行为，不评分，也不看自检答案。") } else { match reason.as_str(){"not_enough_valid_sessions"=>format!("最近连续有效证据 {count}/{REQUIRED}；规则只统计先尝试后求助的完成会话，不评价答案。"),"declined_cooldown"=>format!("你刚拒绝过升级；还需完成 {cooldown} 个会话再重新评估。"),"accepted_pending_next_session"=>"已接受升级；下一会话开始生效（当前会话不自动切换）。".into(),"independent_no_higher_mode"=>"当前已在独立模式，没有更高档建议；可随时手动切回。".into(),_=>"暂无建议。".into()}};
    if available && record_shown { let next=candidate.unwrap(); let _=sessions::record_event(conn,&EventInput{session_id:Some(latest.id.clone()),document_id:Some(latest.document_id.clone()),block_id:None,event_type:"mode_suggestion_shown".into(),dedupe_key:Some(format!("mode_suggestion_shown:{next}:{completed_count}")),payload:json!({"suggested_mode":next,"from_mode":mode,"completed_count":completed_count})}); }
    Ok(json!({"rule_version":PROFILE_RULE_VERSION,"available":available,"suggested_mode":if available{candidate}else{None},"from_mode":mode,"consecutive_valid_sessions":count,"required_consecutive":REQUIRED,"completed_count":completed_count,"next_session_mode":next_setting,"basis_sessions":basis,"basis_summary":basis_summary,"reason":reason,"cooldown_remaining":cooldown,"accepted_pending":accepted_pending}))
}
pub fn profile(conn:&Connection)->Result<Value,String>{analyze_profile(conn,true)}

fn find_state(conn:&Connection,suggested:&str)->Result<(i64,String,String,String),String>{
    let p=analyze_profile(conn,false)?;
    if p.get("available").and_then(Value::as_bool)!=Some(true)||p.get("suggested_mode").and_then(Value::as_str)!=Some(suggested){return Err("no_matching_mode_suggestion".into());}
    Ok((p.get("completed_count").and_then(Value::as_i64).unwrap_or(0),p.get("from_mode").and_then(Value::as_str).unwrap_or("").to_string(),p.get("suggested_mode").and_then(Value::as_str).unwrap_or("").to_string(),p.get("basis_sessions").and_then(Value::as_array).and_then(|a|a.last()).and_then(|v|v.get("session_id")).and_then(Value::as_str).unwrap_or("").to_string()))
}
pub fn accept_suggestion(conn:&Connection,suggested:&str)->Result<Value,String>{
    let (n,from,_suggested,last)=find_state(conn,suggested)?;
    sessions::set_next_session_mode(conn,Some(suggested)).map_err(|e|e.to_string())?;
    let _=sessions::record_event(conn,&EventInput{session_id:Some(last.clone()),document_id:None,block_id:None,event_type:"mode_suggestion_accepted".into(),dedupe_key:Some(format!("mode_suggestion_accepted:{suggested}:{n}")),payload:json!({"suggested_mode":suggested,"from_mode":from,"completed_count":n})});
    Ok(json!({"accepted":true,"suggested_mode":suggested,"from_mode":from,"next_session_mode":suggested,"applies":"next_session_only","note":"当前会话 current_mode 不自动切换；下一会话开始生效。"}))
}
pub fn decline_suggestion(conn:&Connection,suggested:&str)->Result<Value,String>{
    let (n,from,_suggested,last)=find_state(conn,suggested)?;
    let inserted=sessions::record_event(conn,&EventInput{session_id:Some(last.clone()),document_id:None,block_id:None,event_type:"mode_suggestion_declined".into(),dedupe_key:Some(format!("mode_suggestion_declined:{suggested}:{n}")),payload:json!({"suggested_mode":suggested,"from_mode":from,"completed_count":n})}).map_err(|e|e.to_string())?;
    Ok(json!({"declined":true,"suggested_mode":suggested,"inserted":inserted,"cooldown_completed_sessions":REQUIRED,"note":"至少再完成 2 个会话后才重新提示；不改变当前模式或下一会话设置。"}))
}
