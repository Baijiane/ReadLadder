//! Release-gate helper: seeds/checks/cleans SYNTHETIC OS-vault credentials for a
//! separate temp profile. Never touches chat_main/embedding_main; never prints secrets.
use research_reader_lib::credentials::{self, CredentialStore};
use serde_json::json;
fn main(){
    let cmd=std::env::args().nth(1).unwrap_or_else(||"status".into());
    let keys=["p7_gate_chat","p7_gate_embedding"];
    let vals=["synthetic-p7-gate-chat-not-a-real-key-0001","synthetic-p7-gate-embedding-not-a-real-key-0002"];
    let mut store=credentials::default_store();
    if cmd=="seed" { for (k,v) in keys.iter().zip(vals.iter()) { let t=credentials::credential_target(k); if let Err(e)=store.set_secret(&t,v){eprintln!("seed_failed:{k}:{e}");std::process::exit(2);} } }
    else if cmd=="cleanup" { for k in keys { let t=credentials::credential_target(k); let _=store.delete_secret(&t); } }
    let mut present=serde_json::Map::new();
    for k in ["p7_gate_chat","p7_gate_embedding","chat_main","embedding_main"] { let t=credentials::credential_target(k); let ok=matches!(store.get_secret(&t),Ok(Some(_))); present.insert(k.into(),json!(ok)); }
    println!("{}",json!({"command":cmd,"synthetic_presence":{"p7_gate_chat":present["p7_gate_chat"],"p7_gate_embedding":present["p7_gate_embedding"]},"real_presence_boolean_only":{"chat_main":present["chat_main"],"embedding_main":present["embedding_main"]},"note":"No secret value read printed; boolean presence only. Synthetic targets only for gate."}));
}
