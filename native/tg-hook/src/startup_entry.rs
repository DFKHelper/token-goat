//! Installed SessionStart commands bypass ordinary EOF buffering and resident dispatch.
use crate::client::Call;
use std::ffi::OsString;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The SessionStart budget; src/bridges/shim_common.ts::SHIM_SESSION_START_TIMEOUT_MS must stay equal (tests/bridges/copilot_session_start_budget_seam.test.ts reads this line).
pub(crate) const DEFAULT_BUDGET_MS: u64 = 10_000;
const TEST_BUDGET_ENV: &str = "TG_TEST_SESSION_START_BUDGET_MS";
const TEST_BUDGET_MIN_MS: u64 = 1000;
const TEST_BUDGET_MAX_MS: u64 = 600_000;

// Test-only seam, read by the Node shim as well: a plain decimal value in range replaces the budget so a test need not race the clock; anything else is ignored and the default applies.
pub(crate) fn budget_ms() -> u64 {
    budget_from(std::env::var(TEST_BUDGET_ENV).ok().as_deref())
}

fn budget_from(value: Option<&str>) -> u64 {
    match value {
        Some(text) if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) => match text.parse::<u64>() {
            Ok(ms) if (TEST_BUDGET_MIN_MS..=TEST_BUDGET_MAX_MS).contains(&ms) => ms,
            _ => DEFAULT_BUDGET_MS,
        },
        _ => DEFAULT_BUDGET_MS,
    }
}

pub fn is_startup(call: &Call) -> bool {
    matches!(call.harness.as_str(), "copilot_cli" | "vscode") && matches!(call.event.as_str(), "sessionStart" | "SessionStart" | "session_start")
}

/// The call's one deadline: the budget, capped by the harness's hook limit (smallest when unknown) and `limit`.
fn deadline_for(started: Instant, harness: &str, limit: Option<Duration>, budget_ms: u64) -> Instant {
    let host = crate::fallback::Opts::for_call(harness, "", started, limit).deadline.unwrap_or(started);
    host.min(started + Duration::from_millis(budget_ms))
}

#[cfg_attr(windows, allow(unused_variables))]
pub fn run(mut command: Vec<OsString>, started: Instant, call: &Call, limit: Option<Duration>) -> i32 {
    if command.len() < 4 {
        return fail_open("installed startup command unavailable");
    }
    // A self-test probe proves the wiring without the owner, so it neither starts owner work nor waits on the budget.
    if crate::notice::probing() {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        crate::out::emit("{}");
        return 0;
    }
    let deadline = deadline_for(started, &call.harness, limit, budget_ms());
    let epoch = match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(now) => now.as_millis() as u64 + deadline.saturating_duration_since(Instant::now()).as_millis() as u64,
        Err(error) => return fail_open(&error.to_string()),
    };
    command.push(format!("--session-start-deadline={epoch}").into());
    // An already-installed shim may still have its ordinary resident branch.
    // SAFETY: this route runs on main before any client/reader/worker threads.
    unsafe { std::env::set_var("TOKEN_GOAT_HOOK_SERVER", "0") };
    #[cfg(not(windows))]
    {
        // The existing POSIX shim owns a detached group. Inherit stdin directly,
        // and pass the original native deadline rather than waiting for EOF.
        let extra = command[command.len() - 1..].to_vec();
        let opts = crate::fallback::Opts { harness: call.harness.clone(), event: Some(call.event.clone()), deadline: Some(deadline), extra, ..crate::fallback::Opts::bare() };
        crate::fallback::run(&command, crate::fallback::Input::Untouched, "bounded-startup", &opts)
    }
    #[cfg(windows)]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        // The external parent never blocks on input, launch, SQLite or cleanup.
        // Process exit closes every private job even if this worker is blocked.
        let framed: std::sync::Arc<std::sync::Mutex<Option<Vec<u8>>>> = Default::default();
        let framed_here = framed.clone();
        let worker_command = command.clone();
        let (woke_tx, woke_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let command = worker_command;
            let result = execute(&command, epoch, deadline, &framed_here);
            let wake = matches!(&result, Ok((_, _, true)));
            // The answer goes to the main loop first: a slow wake must never hold it back.
            let _ = tx.send(result.map(|(candidate, diagnostics, _)| (candidate, diagnostics)));
            if wake && Instant::now() < deadline {
                // This is the existing index daemon, not an unbounded
                // bootstrap. It claims its own ordinary lifecycle slot.
                if std::env::var_os("TOKEN_GOAT_NO_WORKER_SPAWN").is_none_or(|value| value != "1") {
                    let _ = crate::startup_process::wake_worker(&command[0], &command[3]);
                }
            }
            let _ = woke_tx.send(());
        });
        let stamp_framed = framed.clone();
        let stamp = move || {
            // The lock waits out a stamp the worker has half written.
            if let Ok(slot) = stamp_framed.lock()
                && let Some(bytes) = slot.as_ref()
            {
                crate::session_begun::stamp(bytes);
            }
        };
        let fell_back = match pump(
            &rx,
            &woke_rx,
            deadline,
            crate::out::emit,
            |text| {
                let _ = crate::out::stderr_diagnostic(text.as_bytes());
            },
            stamp,
        ) {
            Pump::Delivered => return 0,
            Pump::Relay(error) => error,
            Pump::Stopped => return fail_open("installed startup worker stopped"),
            Pump::Expired => return fail_open("installed startup overall deadline exceeded"),
        };
        fall_back(&command, &framed, deadline, call, &fell_back)
    }
}

/// How the main loop ended.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq)]
enum Pump {
    Delivered,
    Relay(String),
    Stopped,
    Expired,
}

type Answer = Result<(serde_json::Value, Vec<u8>), String>;

/// Delivers the answer the moment it is waiting, even at an expired deadline, then waits for the worker wake until the deadline. With no answer by [`crate::out::answer_wait_end`] of the deadline it stamps the start begun; the caller prints `{}`.
#[cfg_attr(not(windows), allow(dead_code))]
fn pump(answers: &std::sync::mpsc::Receiver<Answer>, woke: &std::sync::mpsc::Receiver<()>, deadline: Instant, emit: impl FnOnce(&str), note: impl FnOnce(&str), stamp: impl FnOnce()) -> Pump {
    use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
    // The `{}` the caller prints at expiry is written after this wait, so the wait ends a reserve early.
    let give_up = crate::out::answer_wait_end(deadline, Instant::now());
    loop {
        match answers.try_recv() {
            Ok(Ok((candidate, diagnostics))) => {
                deliver(&candidate, &diagnostics, emit, note);
                loop {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        break;
                    }
                    match woke.recv_timeout(left.min(Duration::from_millis(50))) {
                        Err(RecvTimeoutError::Timeout) => {}
                        _ => break,
                    }
                }
                return Pump::Delivered;
            }
            Ok(Err(error)) => return Pump::Relay(error),
            Err(TryRecvError::Disconnected) => return Pump::Stopped,
            Err(TryRecvError::Empty) => {}
        }
        if Instant::now() >= give_up {
            stamp();
            return Pump::Expired;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// Writes the answer, then the diagnostics: a caller that never drains stderr must not delay the answer.
#[cfg_attr(not(windows), allow(dead_code))]
fn deliver(json: &serde_json::Value, notes: &[u8], emit: impl FnOnce(&str), note: impl FnOnce(&str)) {
    emit(&json.to_string());
    note(&String::from_utf8_lossy(notes));
}

/// Relay failed after framing: the same route as other hooks (Node argv, pointer, safe answer).
#[cfg(windows)]
fn fall_back(command: &[OsString], framed: &std::sync::Mutex<Option<Vec<u8>>>, deadline: Instant, call: &Call, reason: &str) -> i32 {
    // A spent relay budget leaves no room for a second route: the first tool call delivers that start.
    if deadline.saturating_duration_since(Instant::now()) <= Duration::from_millis(crate::startup_owner::RESERVE_MS) {
        return fail_open(reason);
    }
    let _ = crate::out::stderr_diagnostic(format!("tg-hook: SessionStart relay failed ({reason}); trying the Node route\n").as_bytes());
    let Some(bytes) = framed.lock().ok().and_then(|mut slot| slot.take()) else { return fail_open(reason) };
    let extra = command[command.len() - 1..].to_vec();
    let opts = crate::fallback::Opts { harness: call.harness.clone(), event: Some(call.event.clone()), deadline: Some(deadline), extra, ..crate::fallback::Opts::bare() };
    crate::fallback::run(command, crate::fallback::Input::Read { bytes, more: false }, "startup-relay-failed", &opts)
}

fn fail_open(reason: &str) -> i32 {
    let _ = crate::out::stderr_diagnostic(format!("tg-hook: SessionStart failed open: {reason}\n").as_bytes());
    crate::out::fail_open_noting("startup", reason.to_string())
}

#[cfg(windows)]
fn frame(mut input: impl std::io::Read) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let count = input.read(&mut buffer).map_err(|e| format!("startup input failed: {e}"))?;
        if count == 0 {
            return Err("stdin closed before a complete JSON object".into());
        }
        if bytes.len() + count > crate::startup_owner::MAX_BYTES {
            return Err("startup input exceeded 1 MiB".into());
        }
        bytes.extend_from_slice(&buffer[..count]);
        match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(value) if value.is_object() => return Ok(bytes),
            Ok(_) => return Err("startup input was not a JSON object".into()),
            Err(error) if error.is_eof() => {}
            Err(error) => return Err(format!("invalid startup JSON: {error}")),
        }
    }
}

#[cfg(windows)]
fn execute(command: &[OsString], epoch: u64, deadline: Instant, framed: &std::sync::Mutex<Option<Vec<u8>>>) -> Result<(serde_json::Value, Vec<u8>, bool), String> {
    use crate::startup_owner::{MAX_BYTES, RESERVE_MS, reader};
    use crate::startup_process::{Child, Job};
    use std::io::Write;
    use std::sync::mpsc;
    let work_deadline = deadline - Duration::from_millis(RESERVE_MS);
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(frame(std::io::stdin()));
    });
    let payload = loop {
        if Instant::now() >= work_deadline {
            // A payload framed before the deadline must not be lost to the order of these checks: look once more before giving up.
            match rx.try_recv() {
                Ok(result) => break result?,
                Err(_) => return Err("startup input deadline exceeded".into()),
            }
        }
        match rx.try_recv() {
            Ok(result) => break result?,
            Err(mpsc::TryRecvError::Disconnected) => return Err("startup input reader stopped".into()),
            Err(mpsc::TryRecvError::Empty) => std::thread::sleep(Duration::from_millis(2)),
        }
    };
    // The payload arrived, so this start has an identity: stamp it begun before any relay work, so a start the budget cuts off anywhere after this point is delivered by the first tool call (a start that settles replaces the stamp with its own marker).
    let stamped = payload.clone();
    if let Ok(mut slot) = framed.lock() {
        crate::session_begun::stamp(&payload);
        *slot = Some(payload.clone());
    }
    // The relay itself is atomically owned too: killing the installed entry
    // closes this strict job, including during nested owner/shim creation.
    let job = Job::new().map_err(|e| format!("startup relay job creation failed: {e}"))?;
    let outcome = (|| -> Result<(serde_json::Value, Vec<u8>, bool), String> {
        if command.len() < 5 || Instant::now() >= work_deadline {
            return Err("startup command unavailable or insufficient time for process-tree cleanup".into());
        }
        let mut args = vec![std::env::current_exe().map_err(|e| e.to_string())?.into_os_string(), "--session-start-owner-v1".into(), epoch.to_string().into()];
        args.extend_from_slice(command);
        let mut child = Child::spawn(&job, &args).map_err(|e| format!("startup relay creation failed: {e}"))?;
        // The canonical response is capped at 1 MiB; the owner adds bounded
        // capability/accounting metadata, as the Node parent also allows.
        let output = reader(child.output.try_clone().map_err(|e| e.to_string())?, MAX_BYTES + 4096);
        let errors = reader(child.errors.try_clone().map_err(|e| e.to_string())?, MAX_BYTES);
        let mut pipe = child.input.take().ok_or("missing startup relay input")?;
        let (tx, input) = mpsc::channel();
        std::thread::spawn(move || {
            let result = pipe.write_all(&payload).map_err(|e| format!("startup relay input failed: {e}"));
            drop(pipe);
            let _ = tx.send(result);
        });
        let mut stdout = None;
        let mut stderr = None;
        let mut input_result = None;
        let mut code = None;
        while Instant::now() < deadline {
            if stdout.is_none() {
                stdout = output.try_recv().ok();
            }
            if stderr.is_none() {
                stderr = errors.try_recv().ok();
            }
            if input_result.is_none() {
                input_result = input.try_recv().ok();
            }
            if code.is_none() {
                code = child.exit_code().map_err(|e| e.to_string())?;
                if code.is_some() {
                    job.terminate().map_err(|e| format!("startup relay cleanup failed: {e}"))?;
                }
            }
            if code.is_some() && stdout.is_some() && stderr.is_some() && input_result.is_some() && job.active().map_err(|e| e.to_string())? == 0 {
                let diagnostics = stderr.ok_or("missing relay stderr")??;
                input_result.ok_or("missing relay input completion")??;
                if code != Some(0) {
                    return Err(format!("startup relay failed: {}", String::from_utf8_lossy(&diagnostics)));
                }
                let mut ack: serde_json::Value = serde_json::from_slice(&stdout.ok_or("missing relay stdout")??).map_err(|e| format!("invalid startup relay acknowledgement: {e}"))?;
                if ack["protocol"] != "tg-session-start-owner-v1"
                    || ack["capability"] != "atomic-job-list"
                    || ack["activeProcesses"] != 0
                    || ack["rootExited"] != true
                    || ack["pipesDrained"] != true
                    || !ack["candidate"].is_object()
                {
                    return Err("startup relay incompatible protocol or unverified cleanup".into());
                }
                return Ok((ack["candidate"].take(), diagnostics, ack["workerWake"] == true));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        Err("startup relay overall deadline exceeded".into())
    })();
    // A start that fails open prints `{}`, so it is owed whatever settle marker the helper wrote before the relay failed (a helper that finished inside its budget but whose answer never arrived): end the helper tree, then re-stamp the start begun, as the Node shim does (src/bridges/copilot_session_start.ts::stampSessionStartOwedFiles).
    if outcome.is_err() {
        let _ = job.terminate();
        crate::session_begun::stamp(&stamped);
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_answer_is_written_before_the_diagnostics() {
        let order = std::cell::RefCell::new(Vec::new());
        let answer = serde_json::json!({"a": 1});
        let say = |text: &str| order.borrow_mut().push(format!("answer {text}"));
        let note = |text: &str| order.borrow_mut().push(format!("note {text}"));
        deliver(&answer, b"noise", say, note);
        assert_eq!(*order.borrow(), vec![r#"answer {"a":1}"#.to_string(), "note noise".to_string()]);
    }

    #[test]
    fn startup_aliases_are_routed_without_changing_other_hooks() {
        for harness in ["copilot_cli", "vscode", "claudecode"] {
            for event in ["sessionStart", "SessionStart", "session_start", "preToolUse"] {
                let (h, e) = (harness.into(), event.into());
                let call = Call { harness: h, event: e, entry: String::new(), script_dir: None, response_timeout: Duration::ZERO, deadline: None };
                assert_eq!(is_startup(&call), harness != "claudecode" && event != "preToolUse");
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn complete_frames_do_not_require_eof_and_invalid_input_is_rejected() {
        assert!(frame(&b"{\"braces\":\"}{\", \"nested\":[{}]}"[..]).is_ok());
        for input in [b"[".as_slice(), b"{}{}", b"{\"x\":}", b""] {
            assert!(frame(input).is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_failed_relay_replays_the_framed_payload_through_the_node_route() {
        let call = Call { harness: "copilot_cli".into(), event: "sessionStart".into(), entry: String::new(), script_dir: None, response_timeout: Duration::ZERO, deadline: None };
        let deadline = Instant::now() + Duration::from_secs(30);
        // Exit 2 proves the Node route answered; unframed, the safe answer exits, so it is not asserted here.
        let node_route: Vec<OsString> = ["cmd.exe", "/D", "/C", "echo {}& exit 2"].iter().map(OsString::from).collect();
        let framed = std::sync::Mutex::new(Some(b"{}".to_vec()));
        assert_eq!(fall_back(&node_route, &framed, deadline, &call, "relay died"), 2);
        assert!(framed.lock().unwrap().is_none(), "the payload is taken once");
    }
}

#[cfg(test)]
mod pump_tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::mpsc::channel;

    // HAND-DERIVED: channels fed by the test itself; the deadline is an Instant already passed or an hour away, so no row races the clock.
    fn past() -> Instant {
        Instant::now()
    }

    fn far() -> Instant {
        Instant::now() + Duration::from_secs(3600)
    }

    #[test]
    fn a_waiting_answer_at_an_expired_deadline_is_delivered() {
        let (tx, rx) = channel::<Answer>();
        let (_woke_tx, woke_rx) = channel::<()>();
        tx.send(Ok((serde_json::json!({"notes": 1}), b"diag".to_vec()))).unwrap();
        let log = RefCell::new(Vec::new());
        let stamps = RefCell::new(0);
        let outcome = pump(&rx, &woke_rx, past(), |text| log.borrow_mut().push(text.to_string()), |_| {}, || *stamps.borrow_mut() += 1);
        assert_eq!(outcome, Pump::Delivered);
        assert_eq!(log.into_inner(), vec!["{\"notes\":1}".to_string()]);
        assert_eq!(stamps.into_inner(), 0);
    }

    #[test]
    fn a_wake_that_never_returns_does_not_hold_the_answer_back() {
        let (tx, rx) = channel::<Answer>();
        let (_woke_tx, woke_rx) = channel::<()>();
        tx.send(Ok((serde_json::json!({"a": 1}), Vec::new()))).unwrap();
        let log = RefCell::new(Vec::new());
        // The wake sender stays alive and silent; the answer is out before the loop waits on it.
        let outcome = pump(&rx, &woke_rx, past(), |text| log.borrow_mut().push(text.to_string()), |_| {}, || {});
        assert_eq!(outcome, Pump::Delivered);
        assert_eq!(log.borrow().len(), 1);
    }

    #[test]
    fn an_answer_in_good_time_is_followed_by_the_wake() {
        let (tx, rx) = channel::<Answer>();
        let (woke_tx, woke_rx) = channel::<()>();
        tx.send(Ok((serde_json::json!({"a": 1}), Vec::new()))).unwrap();
        let order = std::sync::Mutex::new(Vec::new());
        let order_ref = &order;
        std::thread::scope(|scope| {
            scope.spawn(move || {
                // The wake is only released once the answer was emitted.
                while order_ref.lock().unwrap().is_empty() {
                    std::thread::yield_now();
                }
                order_ref.lock().unwrap().push("wake");
                woke_tx.send(()).unwrap();
            });
            let outcome = pump(&rx, &woke_rx, far(), |_| order_ref.lock().unwrap().push("emit"), |_| {}, || {});
            assert_eq!(outcome, Pump::Delivered);
        });
        assert_eq!(*order.lock().unwrap(), vec!["emit", "wake"]);
    }

    #[test]
    fn no_answer_at_the_deadline_stamps_the_start_begun() {
        let (_tx, rx) = channel::<Answer>();
        let (_woke_tx, woke_rx) = channel::<()>();
        let stamps = RefCell::new(0);
        let log = RefCell::new(Vec::new());
        let outcome = pump(&rx, &woke_rx, past(), |text| log.borrow_mut().push(text.to_string()), |_| {}, || *stamps.borrow_mut() += 1);
        assert_eq!(outcome, Pump::Expired);
        assert_eq!(stamps.into_inner(), 1);
        assert!(log.borrow().is_empty());
    }

    #[test]
    fn a_relay_error_and_a_stopped_worker_are_reported() {
        let (tx, rx) = channel::<Answer>();
        let (_woke_tx, woke_rx) = channel::<()>();
        tx.send(Err("boom".into())).unwrap();
        assert_eq!(pump(&rx, &woke_rx, far(), |_| {}, |_| {}, || {}), Pump::Relay("boom".into()));
        drop(tx);
        assert_eq!(pump(&rx, &woke_rx, far(), |_| {}, |_| {}, || {}), Pump::Stopped);
    }
}

#[cfg(test)]
mod budget_tests {
    use super::*;

    #[test]
    fn the_startup_deadline_never_passes_the_harness_limit_or_the_limit_flag() {
        let start = Instant::now();
        let span = |harness: &str, limit: Option<Duration>, budget: u64| deadline_for(start, harness, limit, budget).duration_since(start);
        let smallest = crate::fallback::harness_limit("");
        let unknown = span("no-such-host", None, DEFAULT_BUDGET_MS);
        assert_eq!(unknown, smallest, "an unknown harness gets the smallest limit");
        let vscode = span("vscode", None, DEFAULT_BUDGET_MS);
        assert_eq!(vscode, Duration::from_millis(DEFAULT_BUDGET_MS), "vscode takes the default budget");
        assert_eq!(span("", None, 600_000), smallest, "a seam value above the limit must not raise it");
        assert_eq!(span("copilot_cli", None, 600_000), crate::fallback::harness_limit("copilot_cli"));
        assert_eq!(span("copilot_cli", None, DEFAULT_BUDGET_MS), Duration::from_millis(DEFAULT_BUDGET_MS));
        assert_eq!(span("copilot_cli", Some(Duration::from_millis(500)), DEFAULT_BUDGET_MS), Duration::from_millis(500));
        assert_eq!(span("copilot_cli", Some(Duration::MAX), DEFAULT_BUDGET_MS), Duration::from_millis(DEFAULT_BUDGET_MS));
    }

    #[test]
    fn only_a_plain_in_range_decimal_replaces_the_budget() {
        assert_eq!(budget_from(None), DEFAULT_BUDGET_MS);
        assert_eq!(budget_from(Some("120000")), 120000);
        assert_eq!(budget_from(Some("1000")), 1000);
        assert_eq!(budget_from(Some("600000")), 600000);
        for ignored in ["", "999", "600001", "+5000", "-5000", "5000ms", " 5000", "0x1388", "99999999999999999999999"] {
            assert_eq!(budget_from(Some(ignored)), DEFAULT_BUDGET_MS, "{ignored:?}");
        }
    }
}
