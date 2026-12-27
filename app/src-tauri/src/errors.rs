//! P1-09: bounded error / timeout / cancel / one-repair state machine.
//!
//! No production `skill_runs` table is created. `TestOnlyRunRecord` values are
//! in-memory records used by tests and the evidence binary only. The transport
//! here is a local scripted mock (no socket, no HTTP client, no real API key).
//! Transport and timeout errors are terminal: they are never automatically
//! retried. Parse/validation failures may trigger at most one repair attempt.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorClass { Transport, Timeout, Cancelled, Parse, Validate }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState { Running, Repairing, Succeeded, Failed }

#[derive(Debug, Clone)]
pub enum MockReply {
    Success(Value),
    ParseError(String),
    ValidationError(String),
    TransportError(String),
    Timeout,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestOnlyRunRecord {
    pub run_id: String,
    pub state: RunState,
    pub attempts: u32,
    pub repairs: u32,
    pub terminal_error: Option<ErrorClass>,
    pub terminal_detail: Option<String>,
    pub repair_requests: Vec<String>,
    pub attempt_log: Vec<String>,
    pub in_memory_only: bool,
}

pub type Validator<'a> = dyn Fn(&Value) -> Result<(), String> + 'a;

fn default_validator(value: &Value) -> Result<(), String> {
    if value.is_object() { Ok(()) } else { Err("response must be a JSON object".into()) }
}

/// Run the bounded state machine against a local scripted transport queue.
/// The queue supplies one reply per transport attempt. At most two attempts:
/// original + one repair. Transport/timeout/cancel never consume a repair.
pub fn run_mock_skill(
    replies: Vec<MockReply>,
    validator: Option<&Validator<'_>>,
    run_id: &str,
) -> TestOnlyRunRecord {
    let mut queue: VecDeque<MockReply> = replies.into_iter().collect();
    let mut rec = TestOnlyRunRecord {
        run_id: run_id.to_string(), state: RunState::Running, attempts: 0, repairs: 0,
        terminal_error: None, terminal_detail: None, repair_requests: vec![], attempt_log: vec![],
        in_memory_only: true,
    };
    let validate = validator.unwrap_or(&default_validator);
    loop {
        if rec.attempts >= 2 { break; }
        rec.attempts += 1;
        let reply = queue.pop_front().unwrap_or(MockReply::TransportError("mock queue exhausted".into()));
        match reply {
            MockReply::TransportError(detail) => {
                rec.attempt_log.push(format!("attempt {}: transport_error", rec.attempts));
                rec.state = RunState::Failed; rec.terminal_error = Some(ErrorClass::Transport);
                rec.terminal_detail = Some(detail); break;
            }
            MockReply::Timeout => {
                rec.attempt_log.push(format!("attempt {}: timeout", rec.attempts));
                rec.state = RunState::Failed; rec.terminal_error = Some(ErrorClass::Timeout);
                rec.terminal_detail = Some("deadline exceeded; no automatic retry".into()); break;
            }
            MockReply::Cancelled => {
                rec.attempt_log.push(format!("attempt {}: cancelled", rec.attempts));
                rec.state = RunState::Failed; rec.terminal_error = Some(ErrorClass::Cancelled);
                rec.terminal_detail = Some("cancelled by user".into()); break;
            }
            MockReply::ParseError(detail) => {
                rec.attempt_log.push(format!("attempt {}: parse_error", rec.attempts));
                if rec.repairs < 1 {
                    rec.repairs += 1; rec.state = RunState::Repairing;
                    let prompt = format!("repair attempt: response was not valid JSON ({detail}); return one valid JSON object");
                    rec.repair_requests.push(prompt);
                    rec.attempt_log.push(format!("attempt {}: repair_requested", rec.attempts));
                    continue;
                }
                rec.state = RunState::Failed; rec.terminal_error = Some(ErrorClass::Parse);
                rec.terminal_detail = Some(detail); break;
            }
            MockReply::ValidationError(detail) => {
                rec.attempt_log.push(format!("attempt {}: validation_error", rec.attempts));
                let is_repairable = !detail.to_ascii_lowercase().contains("non_repairable");
                if rec.repairs < 1 && is_repairable {
                    rec.repairs += 1; rec.state = RunState::Repairing;
                    let prompt = format!("repair attempt: response failed validation ({detail}); return one corrected JSON object");
                    rec.repair_requests.push(prompt);
                    rec.attempt_log.push(format!("attempt {}: repair_requested", rec.attempts));
                    continue;
                }
                rec.state = RunState::Failed; rec.terminal_error = Some(ErrorClass::Validate);
                rec.terminal_detail = Some(detail); break;
            }
            MockReply::Success(value) => {
                match validate(&value) {
                    Ok(()) => { rec.attempt_log.push(format!("attempt {}: success", rec.attempts));
                        rec.state = RunState::Succeeded; break; }
                    Err(detail) => {
                        rec.attempt_log.push(format!("attempt {}: validation_error", rec.attempts));
                        if rec.repairs < 1 {
                            rec.repairs += 1; rec.state = RunState::Repairing;
                            rec.repair_requests.push(format!("repair attempt: response failed validation ({detail}); return one corrected JSON object"));
                            rec.attempt_log.push(format!("attempt {}: repair_requested", rec.attempts));
                            continue;
                        }
                        rec.state = RunState::Failed; rec.terminal_error = Some(ErrorClass::Validate);
                        rec.terminal_detail = Some(detail); break;
                    }
                }
            }
        }
    }
    if rec.state == RunState::Running || rec.state == RunState::Repairing {
        rec.state = RunState::Failed;
        rec.terminal_error.get_or_insert(ErrorClass::Validate);
        rec.terminal_detail.get_or_insert_with(|| "attempt budget exhausted".into());
    }
    rec
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn transport_timeout_cancel_do_not_retry() {
        for (reply, class) in [
            (MockReply::TransportError("connection reset".into()), ErrorClass::Transport),
            (MockReply::Timeout, ErrorClass::Timeout),
            (MockReply::Cancelled, ErrorClass::Cancelled),
        ] {
            let r = run_mock_skill(vec![reply, MockReply::Success(json!({"ok":true}))], None, "run");
            assert_eq!(r.state, RunState::Failed);
            assert_eq!(r.attempts, 1);
            assert_eq!(r.repairs, 0);
            assert_eq!(r.terminal_error, Some(class));
            assert!(r.repair_requests.is_empty());
        }
    }

    #[test]
    fn parse_or_validate_allows_at_most_one_repair_then_success() {
        let r = run_mock_skill(vec![MockReply::ParseError("not json".into()), MockReply::Success(json!({"ok":true}))], None, "run");
        assert_eq!((r.state, r.attempts, r.repairs), (RunState::Succeeded, 2, 1));
        let r2 = run_mock_skill(vec![MockReply::ValidationError("missing field".into()), MockReply::Success(json!({"ok":true}))], None, "run2");
        assert_eq!((r2.state, r2.attempts, r2.repairs), (RunState::Succeeded, 2, 1));
        assert!(!r2.repair_requests.is_empty());
    }

    #[test]
    fn second_parse_or_validation_failure_is_terminal_no_third_attempt() {
        let r = run_mock_skill(vec![MockReply::ParseError("bad".into()), MockReply::ParseError("still bad".into()), MockReply::Success(json!({"ok":true}))], None, "run");
        assert_eq!((r.state, r.attempts, r.repairs), (RunState::Failed, 2, 1));
        assert_eq!(r.terminal_error, Some(ErrorClass::Parse));
        assert_eq!(r.attempt_log.iter().filter(|x| x.contains("repair_requested")).count(), 1);
        let r2 = run_mock_skill(vec![MockReply::ValidationError("bad".into()), MockReply::ValidationError("still bad".into()), MockReply::Success(json!({"ok":true}))], None, "run2");
        assert_eq!((r2.state, r2.attempts, r2.repairs), (RunState::Failed, 2, 1));
        assert_eq!(r2.terminal_error, Some(ErrorClass::Validate));
    }

    #[test]
    fn success_first_try_has_no_repair_and_in_memory_record_only() {
        let r = run_mock_skill(vec![MockReply::Success(json!({"answer":"x"}))], Some(&|v| if v.get("answer").is_some() {Ok(())} else {Err("answer required".into())}), "run");
        assert_eq!((r.state, r.attempts, r.repairs), (RunState::Succeeded, 1, 0));
        assert!(r.in_memory_only);
        assert!(r.repair_requests.is_empty());
    }

    #[test]
    fn success_with_invalid_payload_gets_one_repair_then_fails() {
        let v: &Validator = &|val| if val.get("answer").is_some() { Ok(()) } else { Err("answer required".into()) };
        let r = run_mock_skill(vec![MockReply::Success(json!({"wrong":true})), MockReply::Success(json!({"still":true})), MockReply::Success(json!({"answer":"late"}))], Some(v), "run");
        assert_eq!((r.state, r.attempts, r.repairs), (RunState::Failed, 2, 1));
    }
}
