//! The path taken whenever the server cannot answer. Routes, in order: the wrapped command the harness would have run (everything after `--`), then the same Node command rebuilt from `hook-entry.json` when the one the harness named is broken, then the harness's safe answer. A route counts only if it produced an answer the host can read: a command that cannot be started, dies of a signal, overruns its deadline, or prints nothing parseable hands over to the next route, and the stdin this process already read is given to each. Neither Windows nor POSIX `exec` fits: the payload has already been consumed from stdin and must be written back into the child. The Node shim does everything it does today, including starting a server in the background, so the next call is served. Whatever is found missing or broken on the way is recorded in `hook-broken.json` (see notice.rs), never printed to the host.

use std::ffi::OsString;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::capture::{self, Outcome, Stdin};
use crate::{deadline, notice, out, paths, pointer};

/// What of this process's stdin the child gets.
pub enum Input {
    /// Nothing was read: the child reads the same stdin itself, and only the first route can have it.
    Untouched,
    /// These bytes were read; `more` says stdin was not exhausted, so the rest is read in before the first route starts.
    Read { bytes: Vec<u8>, more: bool },
    /// The call's deadline passed with stdin still open: no route can run, so the call ends in the safe answer.
    TimedOut,
}

/// Names, on the wrapped command's environment, why this call was not served. The Node hook path records it with the call's latency row (`stats.detail`, as `native-fallback:<reason>`), which is how `doctor` counts served and fallen-back calls per harness; the answer on stdout is untouched.
pub const REASON_ENV: &str = "TOKEN_GOAT_NATIVE_FALLBACK";

const LIMITS: &str = include_str!("../hook_limits.json");

/// The time one call may take: its host's hook limit from `hook_limits.json`, the smallest when unknown.
// tests/native_hook_limits.test.ts pins the table to SHIM_FALLBACK_TIMEOUT_MS in src/bridges/shim_common.ts.
pub fn harness_limit(harness: &str) -> Duration {
    let table: Option<serde_json::Value> = serde_json::from_str(LIMITS).ok();
    let ms = |v: &serde_json::Value| v.as_u64().filter(|n| *n > 0);
    let harness = out::table_harness(harness);
    let named = table.as_ref().and_then(|t| t.get(harness)).and_then(ms);
    let smallest = table.as_ref().and_then(|t| t.as_object()).and_then(|o| o.values().filter_map(ms).min());
    // limit: used only if the embedded table cannot be read, which a unit test rules out; revisit-when: never
    Duration::from_millis(named.or(smallest).unwrap_or(3_000))
}

/// The most stdin read in whole for a payload past the frame limit.
const MAX_STDIN_BYTES: u64 = 1 << 30;

/// What the chain needs to know about the call, beyond the command itself.
pub struct Opts {
    pub harness: String,
    /// The event argument the shim is run with, in the harness's own spelling; `None` when the flags were incomplete.
    pub event: Option<String>,
    /// One deadline for every route, taken at the start of the call; none starts or runs past it.
    pub deadline: Option<Instant>,
    /// Whether the first route takes two thirds of what is left at most, so the second can still answer.
    pub reserve_second: bool,
    /// Arguments after the entry that the rebuilt command carries too (the startup deadline).
    pub extra: Vec<OsString>,
    /// The resident-server request a call waiting for a lane retries; `None` when no server was tried.
    pub pipe: Option<crate::client::Prepared>,
}

impl Opts {
    pub fn bare() -> Opts {
        Opts { harness: String::new(), event: None, deadline: None, reserve_second: false, extra: Vec::new(), pipe: None }
    }

    /// A hook call that began at `start`; `limit`, a test seam, can only shorten the harness's own limit.
    pub fn for_call(harness: &str, event: &str, start: Instant, limit: Option<Duration>) -> Opts {
        let table = harness_limit(harness);
        let deadline = Some(start + limit.map_or(table, |l| l.min(table)));
        let (harness, event) = (harness.to_string(), Some(event.to_string()));
        Opts { harness, event, deadline, reserve_second: true, ..Opts::bare() }
    }
}

/// What remains for a child to be reaped before we skip notice work altogether.
const REAP_RESERVE: Duration = Duration::from_millis(capture::REAP_BOUND.as_millis() as u64 + 50);

/// What a route leaves for its kill and reap, the post-answer record, and a margin.
const ROUTE_RESERVE: Duration = Duration::from_millis(capture::REAP_BOUND.as_millis() as u64 + out::RECORD_GRACE.as_millis() as u64 + 50);

/// What a route may take: the time to the deadline less [`ROUTE_RESERVE`]; `None` when none is left.
fn route_budget(remaining: Duration) -> Option<Duration> {
    let left = remaining.saturating_sub(ROUTE_RESERVE);
    (!left.is_zero()).then_some(left)
}

fn budget(opts: &Opts) -> Option<Duration> {
    let end = opts.deadline.unwrap_or_else(|| Instant::now() + harness_limit(""));
    route_budget(end.saturating_duration_since(Instant::now()))
}

fn may_continue_to_notice_work(timed_out: bool, remaining: Option<Duration>) -> bool {
    !timed_out && remaining.is_none_or(|left| left > REAP_RESERVE)
}

/// What the first route may take: all that is left, or two thirds of it when a second route can follow.
// At 3000 ms: the routes share 2550; 100 is left to reap, 300 to record, and 50 as margin.
fn first_budget(opts: &Opts, second_follows: bool) -> Option<Duration> {
    budget(opts).map(|left| if opts.reserve_second && second_follows { left * 2 / 3 } else { left })
}

/// The first part of `argv` that names a file which is not there: what to blame in the notice.
fn missing_piece(argv: &[OsString]) -> String {
    let looks_like_path = |s: &&OsString| s.to_string_lossy().contains(['/', '\\']);
    let named = argv.iter().filter(looks_like_path).find(|s| !Path::new(s).exists());
    named.or(argv.first()).map(|s| s.to_string_lossy().to_string()).unwrap_or_default()
}

fn rebuilt(opts: &Opts, data_dir: &str) -> Result<Vec<OsString>, String> {
    let event = opts.event.as_deref().ok_or("no event flag to rebuild the command from")?;
    let found = pointer::load(data_dir)?;
    let shim = found.shim_for(&opts.harness).cloned();
    let node: OsString = found.node.map_or_else(|| "node".into(), Into::into);
    let mut argv = match shim {
        Some(shim) => vec![node, shim.into(), event.into(), found.entry.into()],
        None if opts.harness == "claudecode" => vec![node, found.entry.into(), "hook".into(), event.into()],
        None => return Err("the pointer names no shim and this harness takes no direct entry".into()),
    };
    argv.extend(opts.extra.iter().cloned());
    Ok(argv)
}

/// Reads stdin onto `bytes` up to `cap` more, and whether the read failed; `None` if `deadline` passed first.
// A blocked stdin read cannot be cancelled portably, so a deadline read runs on a thread the caller abandons.
fn read_stdin_by(mut bytes: Vec<u8>, cap: u64, deadline: Option<Instant>) -> Option<(Vec<u8>, bool)> {
    let read = move || {
        let result = std::io::stdin().lock().take(cap).read_to_end(&mut bytes);
        (bytes, result.is_err())
    };
    let Some(end) = deadline else { return Some(read()) };
    let (tx, rx) = std::sync::mpsc::channel();
    // owner: this call; dies when the process exits, which every path out of a timed-out read does
    std::thread::spawn(move || {
        let _ = tx.send(read());
    });
    rx.recv_timeout(stdin_wait(end, Instant::now())).ok()
}

/// How long a stdin read may be waited for: to the deadline less the reserve the safe answer written after a timed-out read needs.
fn stdin_wait(deadline: Instant, now: Instant) -> Duration {
    out::answer_wait_end(deadline, now).saturating_duration_since(now)
}

fn read_rest(first: Vec<u8>, deadline: Option<Instant>) -> Option<Vec<u8>> {
    read_stdin_by(first, MAX_STDIN_BYTES, deadline).map(|(bytes, _)| bytes)
}

/// Runs the routes and returns the code to leave with. Never returns a code that would block the call on this process's own account: 0, or 2 only when a command ran and deliberately said so.
pub fn run(argv: &[OsString], input: Input, reason: &str, opts: &Opts) -> i32 {
    match run_with(argv, input, reason, opts, &Live) {
        Ended::Served(code) => code,
        Ended::SafeAnswered => out::finish(0),
    }
}

/// How [`run_with`] ended: a route served the call, or none did and the notes are written, the safe answer given.
enum Ended {
    Served(i32),
    SafeAnswered,
}

/// Whether the safe answer goes out before a record is started.
#[derive(Clone, Copy)]
enum Answer {
    Already,
    Safe,
    Busy,
}

/// What [`run_with`] reaches outside itself: where the data lives, the routes it runs and how the exit waits for a record. [`Live`] is the real one; a test scripts them.
trait Host {
    fn data_dir(&self) -> Option<String>;
    fn exec(&self, argv: &[OsString], stdin: Stdin, reason: &str, timeout: Duration, opts: &Opts) -> Result<capture::Routed, capture::Failure>;
    fn record(&self, write: Box<dyn FnOnce() + Send>, deadline: Option<Instant>, wait: out::RecordWait, answer: Answer) -> bool;
    /// Writes one line to stderr, bounded by the call's deadline.
    fn diagnostic(&self, _text: &str) {}
    /// Clears the notice events from before `began` after a route served, bounded by the call's deadline.
    fn clear_notice(&self, dir: &str, began: &str, deadline: Option<Instant>);
}

struct Live;

impl Host for Live {
    fn data_dir(&self) -> Option<String> {
        paths::data_dir()
    }

    fn exec(&self, argv: &[OsString], stdin: Stdin, reason: &str, timeout: Duration, opts: &Opts) -> Result<capture::Routed, capture::Failure> {
        // Each lane poll of a waiting call: the server is retried when this call has one prepared, else the poll only sleeps.
        let between = |pause: Duration, end: Instant| match opts.pipe.as_ref() {
            Some(pipe) => pipe.poll(pause, end),
            None => capture::sleep_poll(pause, end),
        };
        capture::exec_between(&crate::lanes::Lanes::under(self.data_dir()), argv, stdin, reason, timeout, &opts.harness, opts.event.as_deref().unwrap_or(""), &between)
    }

    fn record(&self, write: Box<dyn FnOnce() + Send>, deadline: Option<Instant>, wait: out::RecordWait, answer: Answer) -> bool {
        match answer {
            Answer::Already => out::record_waiting(write, deadline, wait),
            Answer::Safe => out::answer_then_record(out::answer_safely, write, deadline, wait),
            Answer::Busy => out::answer_then_record(out::answer_busy, write, deadline, wait),
        }
    }

    fn diagnostic(&self, text: &str) {
        let _ = out::stderr_diagnostic(text.as_bytes());
    }

    fn clear_notice(&self, dir: &str, began: &str, deadline: Option<Instant>) {
        let (dir, began) = (dir.to_string(), began.to_string());
        out::record_bounded(move || notice::clear(&dir, &began), deadline);
    }
}

fn run_with(argv: &[OsString], input: Input, reason: &str, opts: &Opts, host: &dyn Host) -> Ended {
    // A timed-out read leaves no stdin for any route; the deadline has passed, so none starts.
    let timed_out = matches!(input, Input::TimedOut);
    // Whether the process's own stdin is still whole: nothing read, and no route has run that may have read it.
    let mut stdin_whole = matches!(input, Input::Untouched);
    let bytes = match input {
        Input::Untouched | Input::TimedOut => None,
        Input::Read { bytes, more: false } => Some(bytes),
        Input::Read { bytes, more: true } => read_rest(bytes, opts.deadline),
    };
    // Too little time to reap: answer safely before the pointer file is read or any notice written.
    let remaining = opts.deadline.map(|end| end.saturating_duration_since(Instant::now()));
    if !may_continue_to_notice_work(timed_out, remaining) {
        out::answer_safely();
        out::finish(0)
    }
    let first_in = || bytes.as_deref().map_or(Stdin::Inherit, Stdin::Bytes);
    let later_in = |whole: bool| bytes.as_deref().map_or(if whole { Stdin::Inherit } else { Stdin::Null }, Stdin::Bytes);
    let data_dir = host.data_dir();
    // Notices are written after the call is answered, so a slow disk never delays the host.
    let notes = std::cell::RefCell::new(Vec::<(&str, String, String)>::new());
    let record = |route: &'static str, path: &str, error: &str| notes.borrow_mut().push((route, path.to_string(), error.to_string()));
    let pending_notes = |extra: Option<Note>| {
        let mut pending = notes.take();
        pending.extend(extra);
        pending
    };
    let mut failed_argv: Option<Vec<OsString>> = None;
    let mut lane_busy = false;
    let mut lane_unusable: Option<String> = None;
    let second = data_dir.as_ref().map(|dir| rebuilt(opts, dir));
    let second_follows = matches!(&second, Some(Ok(s)) if s.as_slice() != argv);
    let began = notice::iso_utc(std::time::SystemTime::now());
    if let Some(timeout) = first_budget(opts, second_follows) {
        match host.exec(argv, first_in(), reason, timeout, opts) {
            // A server answered while the call waited for a lane: served as it is, with no route failure recorded.
            Ok(capture::Routed::Answered(code)) => return Ended::Served(code),
            Ok(capture::Routed::Ran(done)) => {
                // With no notice there is nothing to clear, and clearing takes a lock file.
                if let Some(dir) = data_dir.as_deref().filter(|dir| Path::new(dir).join(notice::FILE_NAME).exists()) {
                    host.clear_notice(dir, &began, opts.deadline);
                }
                return Ended::Served(finish(done));
            }
            Err(failure) => {
                lane_busy |= failure.is_busy_lane();
                lane_unusable = lane_unusable.or_else(|| failure.unusable_lane());
                // A route that never started cannot have read stdin; one that did may have, so the second gets none.
                stdin_whole &= matches!(failure, capture::Failure::Spawn(_) | capture::Failure::NoCommand | capture::Failure::NoLane(_));
                if !failure.is_lane_refusal() {
                    record("node-argv", &missing_piece(argv), &failure.to_string());
                }
                failed_argv = Some(argv.to_vec());
            }
        }
    }
    if let (Some(dir), Some(second)) = (&data_dir, second) {
        match second {
            Ok(second) if failed_argv.as_deref() != Some(second.as_slice()) => {
                if let Some(timeout) = budget(opts) {
                    match host.exec(&second, later_in(stdin_whole), "pointer-route", timeout, opts) {
                        Ok(capture::Routed::Answered(code)) => {
                            // The first route's failure is saved as for a second route that ran; with none, nothing is written.
                            let pending = pending_notes(None);
                            if !pending.is_empty() {
                                record_notes(pending, data_dir.clone(), opts.deadline, host, Answer::Already);
                            }
                            return Ended::Served(code);
                        }
                        Ok(capture::Routed::Ran(done)) => {
                            record_notes(pending_notes(None), data_dir.clone(), opts.deadline, host, Answer::Already);
                            return Ended::Served(finish(done));
                        }
                        Err(failure) => {
                            lane_busy |= failure.is_busy_lane();
                            lane_unusable = lane_unusable.or_else(|| failure.unusable_lane());
                            if !failure.is_lane_refusal() {
                                record("node-pointer", &missing_piece(&second), &failure.to_string());
                            }
                        }
                    }
                }
            }
            Ok(_) => {}
            Err(why) => record("pointer", &Path::new(dir).join(pointer::FILE_NAME).to_string_lossy(), &why),
        }
    }
    let harness = opts.harness.as_str();
    let event = opts.event.as_deref().unwrap_or("");
    if lane_busy || lane_unusable.is_some() {
        // Every answer writes the route failures from before the lane wait, plus its own note.
        let busy = lane_unusable.is_none() && deadline::lost_answer(harness, event, bytes.as_deref()) == deadline::Deadline::Busy;
        let answer = if busy { Answer::Busy } else { Answer::Safe };
        match lane_unusable {
            Some(why) => {
                // No server can run here, so a busy answer would refuse the call for ever: it is allowed, and the folder is named once.
                host.diagnostic(&format!("tg-hook: no hook lane could be used, so the call was allowed: {why}\n"));
                record_notes(pending_notes(Some((notice::LANE_DIR_ROUTE, String::new(), why))), data_dir.clone(), opts.deadline, host, answer);
            }
            None if busy => {
                let busy_note = (notice::BUSY_ROUTE, String::new(), "no lane freed before the deadline; the host was told to run the call again".to_string());
                record_notes(pending_notes(Some(busy_note)), data_dir.clone(), opts.deadline, host, answer);
            }
            None => {
                record_notes(pending_notes(None), data_dir.clone(), opts.deadline, host, answer);
            }
        }
        return Ended::SafeAnswered;
    }
    // Ruling 401-F: when every route failed or timed out, even a write or shell call gets the safe answer, never busy, because our own failure must not block the user's work.
    record_notes(safe_answer_notes(pending_notes(None)), data_dir.clone(), opts.deadline, host, Answer::Safe);
    Ended::SafeAnswered
}

/// One failure a route left behind: the route, the path to blame and the error.
type Note = (&'static str, String, String);

/// What the exit waits for `pending`: a note recorded after a route failed is a broken-install signal and is waited for like the fail-open notice; busy and lane-folder notes are contention, so only the grace.
fn note_wait(pending: &[Note]) -> out::RecordWait {
    if pending.iter().all(|note| note.0 == notice::BUSY_ROUTE || note.0 == notice::LANE_DIR_ROUTE) { out::RecordWait::Grace } else { out::RecordWait::Deadline }
}

/// The notes a call that gave the safe answer writes: its route failures, or its safe-answer note alone when it had none, so one call counts once.
fn safe_answer_notes(mut pending: Vec<Note>) -> Vec<Note> {
    if pending.is_empty() {
        pending.push(("safe-answer", String::new(), "every route failed; the host was given its safe answer".to_string()));
    }
    pending
}

/// Writes `pending` into `data_dir` through `host`, which waits as [`note_wait`] says and gives the safe answer first when `answer` says so.
fn record_notes(pending: Vec<Note>, data_dir: Option<String>, deadline: Option<Instant>, host: &dyn Host, answer: Answer) -> bool {
    let wait = note_wait(&pending);
    host.record(Box::new(note_writer(data_dir, pending, deadline)), deadline, wait, answer)
}

/// What writes `notes` into `data_dir`, for [`out::record_waiting`]: nothing once `deadline` has passed, so a late note never outlives the call.
fn note_writer(data_dir: Option<String>, notes: Vec<Note>, deadline: Option<Instant>) -> impl FnOnce() + Send + 'static {
    move || {
        let in_time = deadline.is_none_or(|end| Instant::now() < end);
        if let (Some(dir), true) = (&data_dir, in_time) {
            let refs: Vec<(&str, &str, &str)> = notes.iter().map(|(route, path, error)| (*route, path.as_str(), error.as_str())).collect();
            notice::record_many(dir, &refs);
        }
    }
}

/// A route's answer is already on stdout; the exit code that goes with it.
fn finish(done: Outcome) -> i32 {
    match done.code {
        2 => 2,
        _ => 0,
    }
}

/// Reads stdin until EOF, more than `limit` bytes, or `deadline` with stdin still open.
pub fn read_stdin(limit: usize, deadline: Option<Instant>) -> Input {
    let read = read_stdin_by(Vec::new(), limit as u64 + 1, deadline);
    let Some((bytes, failed)) = read else { return Input::TimedOut };
    match failed {
        true if bytes.is_empty() => Input::Untouched,
        // A read error mid-stream leaves the rest for the child to find, exactly as it would have.
        true => Input::Read { bytes, more: true },
        false => {
            let more = bytes.len() > limit;
            Input::Read { bytes, more }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_stdin_still_open_is_given_up_on_a_reserve_before_the_deadline_so_the_safe_answer_has_time() {
        let now = Instant::now();
        let wait = stdin_wait(now + Duration::from_secs(3), now);
        assert_eq!(wait, Duration::from_secs(3) - out::ANSWER_RESERVE, "the wait must leave the answer reserve unspent");
        assert!(wait > Duration::from_millis(2_800), "the shortest host limit must keep nearly all its time for stdin");
        assert_eq!(stdin_wait(now + Duration::from_millis(40), now), Duration::from_millis(20), "a deadline nearer than the reserve still gets half its time");
        assert_eq!(stdin_wait(now, now), Duration::ZERO, "a spent deadline waits no time");
    }

    use super::*;

    fn slashed(path: &std::path::Path) -> String {
        path.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")
    }

    fn pointer_dir(name: &str, with_shim: bool) -> (std::path::PathBuf, String) {
        let root = std::env::temp_dir().join(format!("tg-fb-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let exe = if cfg!(windows) { ".exe" } else { "" };
        for file in ["bundle/token-goat.mjs", "hooks/token-goat-shim.cjs"].into_iter().map(String::from).chain([format!("bin/node{exe}")]) {
            let path = root.join(&file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "x").unwrap();
        }
        let base = slashed(&root);
        let shim = if with_shim { format!("\"{base}/hooks/token-goat-shim.cjs\"") } else { "null".into() };
        let text = format!(
            "{{\"schema\":1,\"version\":\"1\",\"bundleDir\":\"{base}/bundle\",\"entry\":\"{base}/bundle/token-goat.mjs\",\"node\":\"{base}/bin/node{exe}\",\"shim\":{shim},\"nativeBin\":\"{base}/n/tg-hook{exe}\",\"writtenAt\":\"t\"}}"
        );
        std::fs::write(root.join(pointer::FILE_NAME), text).unwrap();
        let dir = root.to_string_lossy().to_string();
        (root, dir)
    }

    #[test]
    fn the_pointer_route_is_node_shim_event_entry_then_the_startup_extras() {
        let (root, dir) = pointer_dir("shim", true);
        let opts = Opts { harness: "codex".into(), event: Some("PreToolUse".into()), extra: vec!["--x=1".into()], ..Opts::bare() };
        let argv = rebuilt(&opts, &dir).unwrap();
        let shown: Vec<String> = argv.iter().map(|a| a.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")).collect();
        assert!(shown[0].contains("/bin/node"), "{shown:?}");
        assert!(shown[1].ends_with("/hooks/token-goat-shim.cjs") && shown[2] == "PreToolUse" && shown[3].ends_with("/bundle/token-goat.mjs"), "{shown:?}");
        assert_eq!(shown[4], "--x=1");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn without_a_shim_only_claude_takes_the_entry_directly_and_without_an_event_nothing_is_rebuilt() {
        let (root, dir) = pointer_dir("noshim", false);
        let claude = Opts { harness: "claudecode".into(), event: Some("pre_tool_use".into()), ..Opts::bare() };
        let argv = rebuilt(&claude, &dir).unwrap();
        assert_eq!((argv[2].to_string_lossy().as_ref(), argv[3].to_string_lossy().as_ref()), ("hook", "pre_tool_use"));
        let other = Opts { harness: "grok".into(), event: Some("stop".into()), ..Opts::bare() };
        assert!(rebuilt(&other, &dir).is_err());
        assert!(rebuilt(&Opts::bare(), &dir).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_expired_deadline_leaves_no_budget_and_a_deadline_caps_the_route_timeout() {
        let past = Opts { deadline: Some(Instant::now()), ..Opts::bare() };
        assert!(budget(&past).is_none());
        let near = Opts { deadline: Some(Instant::now() + Duration::from_secs(5)), ..Opts::bare() };
        assert!(budget(&near).unwrap() <= Duration::from_secs(5));
        assert!(budget(&Opts::bare()).unwrap() <= harness_limit(""));
    }

    #[test]
    fn the_limits_are_the_table_and_an_unknown_or_missing_harness_gets_the_smallest() {
        assert_eq!(harness_limit("grok"), Duration::from_millis(3_000));
        assert_eq!(harness_limit("codex"), Duration::from_millis(45_000));
        assert_eq!(harness_limit(""), Duration::from_millis(3_000));
        assert_eq!(harness_limit("some-new-host"), Duration::from_millis(3_000));
    }

    #[test]
    fn vscode_takes_the_copilot_cli_limit() {
        assert_eq!(harness_limit("vscode"), harness_limit("copilot_cli"));
        assert_eq!(harness_limit("vscode"), Duration::from_millis(45_000));
    }

    #[test]
    fn one_deadline_from_the_start_of_the_call_serves_every_route() {
        let start = Instant::now() - Duration::from_secs(60);
        let spent = Opts::for_call("codex", "pre_tool_use", start, None);
        assert!(budget(&spent).is_none(), "a call that began 60 s ago has nothing left for any route");
        let fresh = Opts::for_call("codex", "pre_tool_use", Instant::now(), None);
        assert!(budget(&fresh).unwrap() <= Duration::from_millis(45_000));
        let seam = Opts::for_call("codex", "pre_tool_use", Instant::now(), Some(Duration::from_millis(500)));
        assert!(budget(&seam).unwrap() <= Duration::from_millis(500));
        let (shared, whole_left) = (first_budget(&seam, true).unwrap(), budget(&seam).unwrap());
        assert!(shared < whole_left, "no share kept for the second route");
        let whole = first_budget(&Opts::bare(), true).unwrap();
        assert!(whole > Duration::from_millis(2_000), "a startup call keeps its whole deadline");
    }

    #[test]
    fn the_first_route_keeps_a_share_only_when_a_second_route_can_follow() {
        let opts = Opts::for_call("codex", "pre_tool_use", Instant::now(), None);
        let (alone, shared) = (first_budget(&opts, false).unwrap(), first_budget(&opts, true).unwrap());
        assert!(shared < alone, "a second route follows: {shared:?} must be under {alone:?}");
        let why = format!("no second route: the first gets the whole limit, got {alone:?}");
        assert!(alone > Duration::from_millis(40_000), "{why}");
    }

    #[test]
    fn a_limit_override_can_only_lower_the_harness_limit() {
        let table = harness_limit("codex");
        let span = |limit: Option<Duration>| {
            let start = Instant::now();
            Opts::for_call("codex", "e", start, limit).deadline.unwrap().duration_since(start)
        };
        assert_eq!(span(None), table);
        assert_eq!(span(Some(Duration::from_millis(500))), Duration::from_millis(500));
        assert_eq!(span(Some(Duration::ZERO)), Duration::ZERO);
        assert_eq!(span(Some(table + Duration::from_millis(1))), table, "one past the table must not raise it");
        assert_eq!(span(Some(Duration::from_millis(u64::MAX))), table, "a huge value must not raise or panic");
        assert_eq!(span(Some(Duration::MAX)), table);
    }

    #[test]
    fn a_route_stops_a_reserve_before_the_deadline_and_none_starts_inside_the_reserve() {
        let spare = Duration::from_millis(5_000);
        assert_eq!(route_budget(spare), Some(spare - ROUTE_RESERVE), "the route must leave the reserve unspent");
        assert!(ROUTE_RESERVE.as_millis() >= capture::REAP_BOUND.as_millis() + out::RECORD_GRACE.as_millis() + 50, "the reserve must cover reaping, the bounded record, and a margin",);
        assert!(route_budget(ROUTE_RESERVE).is_none(), "a deadline no further than the reserve leaves no route to start");
    }

    #[test]
    fn three_hundred_ms_left_skips_routes_without_short_circuiting_notice_work() {
        let remaining = Duration::from_millis(300);
        assert!(route_budget(remaining).is_none(), "the route reserve must prevent a child from starting");
        assert!(may_continue_to_notice_work(false, Some(remaining)), "300 ms remains above the 150 ms reap reserve, so notice work must not be short-circuited");
    }

    #[test]
    fn a_note_is_written_only_while_the_call_has_time_left() {
        let dir = std::env::temp_dir().join(format!("tg-fallback-notes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let data_dir = || Some(dir.to_str().unwrap().to_string());
        let notes = || vec![("node-argv", "p".to_string(), "e".to_string())];
        let file = dir.join(notice::FILE_NAME);
        let passed = Instant::now();
        note_writer(data_dir(), notes(), Some(passed))();
        let late = file.exists();
        note_writer(data_dir(), notes(), None)();
        let on_time = file.exists();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!late, "a note whose deadline had passed must not be written");
        assert!(on_time, "a note with no deadline against it must be written");
    }

    #[test]
    fn notes_left_by_a_failed_route_are_waited_for_to_the_deadline_and_none_only_for_the_grace() {
        let failed: Vec<Note> = vec![("node-argv", "old.mjs".to_string(), "exited 1".to_string())];
        assert!(matches!(note_wait(&failed), out::RecordWait::Deadline), "a note after a failed route is a broken-install signal and must outlast the grace");
        assert!(matches!(note_wait(&[]), out::RecordWait::Grace), "with no failed route the normal grace stands");
    }

    /// The scripted route end that stands for the resident server answering while the call waited for a lane; no real route ends with this code.
    const SERVER_ANSWERED: i32 = 99;

    /// A host whose routes end as scripted and whose records are logged as (answer, wait) instead of written.
    struct Scripted {
        dir: String,
        routes: std::cell::RefCell<std::collections::VecDeque<Result<Outcome, capture::Failure>>>,
        records: std::cell::RefCell<Vec<(&'static str, &'static str)>>,
        stderr: std::cell::RefCell<Vec<String>>,
        stdins: std::cell::RefCell<Vec<&'static str>>,
        cleared: std::cell::RefCell<Vec<String>>,
    }

    impl Host for Scripted {
        fn data_dir(&self) -> Option<String> {
            Some(self.dir.clone())
        }

        fn exec(&self, _: &[OsString], stdin: Stdin, _: &str, _: Duration, _: &Opts) -> Result<capture::Routed, capture::Failure> {
            let given = match stdin {
                Stdin::Inherit => "inherit",
                Stdin::Bytes(_) => "bytes",
                Stdin::Null => "null",
            };
            self.stdins.borrow_mut().push(given);
            let end = self.routes.borrow_mut().pop_front().expect("a route ran that the script did not give an end");
            match end {
                Ok(Outcome { code: SERVER_ANSWERED }) => Ok(capture::Routed::Answered(0)),
                other => other.map(capture::Routed::Ran),
            }
        }

        fn record(&self, write: Box<dyn FnOnce() + Send>, _: Option<Instant>, wait: out::RecordWait, answer: Answer) -> bool {
            write();
            let answer = match answer {
                Answer::Safe => "safe answer first",
                Answer::Busy => "busy answer first",
                Answer::Already => "answer already out",
            };
            let wait = if matches!(wait, out::RecordWait::Deadline) { "deadline" } else { "grace" };
            self.records.borrow_mut().push((answer, wait));
            true
        }

        fn diagnostic(&self, text: &str) {
            self.stderr.borrow_mut().push(text.to_string());
        }

        fn clear_notice(&self, dir: &str, _: &str, _: Option<Instant>) {
            self.cleared.borrow_mut().push(dir.to_string());
        }
    }

    /// What `run_with` recorded, and how it ended, when its routes end as `routes` say; the pointer names a node and a shim, so a second route follows the first.
    fn drive(name: &str, routes: Vec<Result<Outcome, capture::Failure>>) -> (Vec<(&'static str, &'static str)>, Ended) {
        let (records, ended, _, _) = drive_call(name, "codex", b"{}", routes);
        (records, ended)
    }

    /// What `drive_call` returns: the host's records, how the call ended, the route of each event written, and the busy and lane-folder counts.
    type CallOutcome = (Vec<(&'static str, &'static str)>, Ended, Vec<String>, (u64, u64));

    /// Like `drive`, for a call `harness` sends with `payload` as its stdin; also returns the route of each note written.
    fn drive_call(name: &str, harness: &str, payload: &[u8], routes: Vec<Result<Outcome, capture::Failure>>) -> CallOutcome {
        drive_input(name, harness, Input::Read { bytes: payload.to_vec(), more: false }, routes)
    }

    /// Like `drive_call`, for a call whose stdin is `input`, including one that was never read.
    fn drive_input(name: &str, harness: &str, input: Input, routes: Vec<Result<Outcome, capture::Failure>>) -> CallOutcome {
        drive_input_stderr(name, harness, input, routes).0
    }

    /// Like `drive_input`, also returning each line the call wrote to stderr.
    fn drive_input_stderr(name: &str, harness: &str, input: Input, routes: Vec<Result<Outcome, capture::Failure>>) -> (CallOutcome, Vec<String>) {
        let (root, dir) = pointer_dir(name, true);
        let host = Scripted {
            dir: dir.clone(),
            routes: std::cell::RefCell::new(routes.into()),
            records: Default::default(),
            stderr: Default::default(),
            stdins: Default::default(),
            cleared: Default::default(),
        };
        let opts = Opts::for_call(harness, "PreToolUse", Instant::now(), None);
        let ended = run_with(&[OsString::from("tg-missing-bin")], input, "test", &opts, &host);
        let noted = noted_routes(&dir);
        let counts = busy_and_lane_counts(&dir);
        let _ = std::fs::remove_dir_all(&root);
        ((host.records.take(), ended, noted, counts), host.stderr.take())
    }

    /// The busy answers and the unusable-lane-folder notes counted in the notice file under `dir`; zero when none was written.
    fn busy_and_lane_counts(dir: &str) -> (u64, u64) {
        let text = std::fs::read_to_string(std::path::Path::new(dir).join(notice::FILE_NAME)).unwrap_or_default();
        let value: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
        (value["busy"]["count"].as_u64().unwrap_or(0), value["laneDir"]["count"].as_u64().unwrap_or(0))
    }

    /// The route of each event in the notice file under `dir`, in order; empty when none was written.
    fn noted_routes(dir: &str) -> Vec<String> {
        let text = std::fs::read_to_string(std::path::Path::new(dir).join(notice::FILE_NAME)).unwrap_or_default();
        let value: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
        value["events"].as_array().map_or_else(Vec::new, |events| events.iter().filter_map(|event| event["route"].as_str().map(String::from)).collect())
    }

    #[test]
    fn a_route_that_served_after_a_failed_one_has_its_note_waited_for_to_the_deadline() {
        let (records, ended) = drive("served-after-failed", vec![Err(capture::Failure::Exit(1)), Ok(Outcome { code: 0 })]);
        assert!(matches!(ended, Ended::Served(0)));
        assert_eq!(records, [("answer already out", "deadline")], "the note of a failed first route must go through the host's record, waited for to the deadline");
    }

    #[test]
    fn when_every_route_failed_the_safe_answer_goes_first_and_its_note_is_waited_for_to_the_deadline() {
        let (records, ended) = drive("all-failed", vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::Exit(1))]);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("safe answer first", "deadline")], "the safe-answer note must go through the host's record, after the answer, waited for to the deadline");
    }

    /// HAND-DERIVED: a server answer that ends the second route's lane wait still saves the first route's failure, as the arm after a second route that ran does.
    #[test]
    fn a_late_server_answer_on_the_second_route_saves_the_first_routes_failure() {
        let (records, ended, noted, _) = drive_call("late-answer-after-failed", "codex", b"{}", vec![Err(capture::Failure::Exit(1)), Ok(Outcome { code: SERVER_ANSWERED })]);
        assert!(matches!(ended, Ended::Served(0)));
        assert_eq!(noted, ["node-argv"], "the failed first route was served over without a note");
        assert_eq!(records, [("answer already out", "deadline")], "the note must go through the host's record, after the answer, waited for to the deadline");
    }

    /// HAND-DERIVED: a server answer after routes that failed for want of a lane only (no route broke) writes nothing.
    #[test]
    fn a_late_server_answer_after_no_failed_route_writes_nothing() {
        let (records, ended, noted, counts) =
            drive_call("late-answer-no-failure", "codex", b"{}", vec![Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy)), Ok(Outcome { code: SERVER_ANSWERED })]);
        assert!(matches!(ended, Ended::Served(0)));
        assert_eq!((records, noted, counts), (vec![], Vec::<String>::new(), (0, 0)), "a call no route broke wrote a note");
    }

    /// HAND-DERIVED: a call the server answers on its first lane wait writes nothing.
    #[test]
    fn a_server_answer_on_the_first_route_writes_nothing() {
        let (records, ended, noted, _) = drive_call("first-answer", "codex", b"{}", vec![Ok(Outcome { code: SERVER_ANSWERED })]);
        assert!(matches!(ended, Ended::Served(0)));
        assert!(records.is_empty() && noted.is_empty(), "records {records:?} notes {noted:?}");
    }

    /// HAND-DERIVED: a call whose routes all failed for other reasons records each route failure and no safe-answer note beside them.
    #[test]
    fn a_call_whose_routes_all_failed_records_its_route_failures_and_no_safe_answer_note() {
        let (_, _, noted, _) = drive_call("all-failed-notes", "codex", b"{}", vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::Exit(1))]);
        assert_eq!(noted, ["node-argv", "node-pointer"], "a call whose routes failed must record each route failure and no safe-answer note, which would count the call twice");
    }

    /// HAND-DERIVED: a call that gave the safe answer with no route failure to show writes its safe-answer note as its one event.
    #[test]
    fn a_safe_answer_with_no_route_failure_keeps_its_safe_answer_note_as_its_one_note() {
        let notes = safe_answer_notes(Vec::new());
        assert_eq!(notes.iter().map(|note| note.0).collect::<Vec<_>>(), ["safe-answer"], "a call with no route failure must keep its safe-answer note, so a failed call is never invisible to doctor");
    }

    /// HAND-DERIVED: a safe answer beside a route failure writes only that failure, so one call counts once.
    #[test]
    fn a_safe_answer_beside_a_route_failure_writes_only_the_failure() {
        let failure = ("node-argv", "/x".to_string(), "cannot start".to_string());
        let notes = safe_answer_notes(vec![failure]);
        assert_eq!(notes.iter().map(|note| note.0).collect::<Vec<_>>(), ["node-argv"], "a call with a route failure must not also write its safe-answer note");
    }

    /// HAND-DERIVED: a note wait is the grace when every pending note is a busy or lane-folder note, and the deadline otherwise.
    #[test]
    fn note_wait_grants_only_the_grace_when_every_pending_note_is_busy_or_lane_dir() {
        let note = |route: &'static str| (route, String::new(), String::new());
        assert!(matches!(note_wait(&[]), out::RecordWait::Grace), "no pending note must wait the grace only");
        assert!(matches!(note_wait(&[note(notice::BUSY_ROUTE)]), out::RecordWait::Grace), "busy-only notes must not wait the whole deadline");
        assert!(matches!(note_wait(&[note(notice::LANE_DIR_ROUTE)]), out::RecordWait::Grace), "lane-folder-only notes must not wait the whole deadline");
        assert!(matches!(note_wait(&[note(notice::BUSY_ROUTE), note(notice::LANE_DIR_ROUTE)]), out::RecordWait::Grace), "busy and lane-folder notes together must wait the grace only");
        assert!(matches!(note_wait(&[note("node-argv"), note(notice::BUSY_ROUTE)]), out::RecordWait::Deadline), "a route failure beside a busy note must wait to the deadline");
        assert!(matches!(note_wait(&[note("safe-answer")]), out::RecordWait::Deadline), "a safe-answer note must wait to the deadline");
    }

    /// HAND-DERIVED: a write call whose lane was busy with no route failure before it waits only the grace for its busy note.
    #[test]
    fn a_busy_only_write_call_waits_only_the_grace_for_its_busy_note() {
        let routes = vec![Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, _, noted, (busy, _)) = drive_call("busy-only-write", "claudecode", br#"{"tool_name":"Write","tool_input":{}}"#, routes);
        assert_eq!(records, [("busy answer first", "grace")], "a busy-only write call must wait only the grace for its busy note");
        assert!(noted.is_empty(), "a busy-only write call must write no event; it wrote {noted:?}");
        assert_eq!(busy, 1, "a busy-only write call must count its one busy answer");
    }

    /// HAND-DERIVED: a lane-busy write call answered busy counts one busy answer and writes the route failure gathered before its lane wait.
    #[test]
    fn a_lane_busy_write_call_counts_one_busy_answer_and_keeps_its_route_failure() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, noted, (busy, _)) = drive_call("lane-busy-write", "claudecode", br#"{"tool_name":"Write","tool_input":{}}"#, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("busy answer first", "deadline")], "a lane-busy write call with a route failure must be answered busy, its notes waited for to the deadline");
        assert_eq!(noted, ["node-argv"], "a lane-busy write call must write the route failure gathered before its lane wait; it wrote {noted:?}");
        assert_eq!(busy, 1, "a lane-busy write call must count its one busy answer in the busy object");
    }

    /// HAND-DERIVED: a lane-busy read-only call writes the route failure from before its lane wait only.
    #[test]
    fn a_lane_busy_read_only_call_records_its_route_failure() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, noted, (busy, _)) = drive_call("lane-busy-read", "claudecode", br#"{"tool_name":"Read","tool_input":{}}"#, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("safe answer first", "deadline")], "a lane-busy read-only call with a route failure must wait to the deadline for it");
        assert_eq!(noted, ["node-argv"], "a lane-busy read-only call must write the route failure gathered before its lane wait; it wrote {noted:?}");
        assert_eq!(busy, 0, "a lane-busy read-only call must write no busy note of its own");
    }

    /// HAND-DERIVED: a lane-busy read-only call with no earlier route failure writes nothing.
    #[test]
    fn a_lane_busy_read_only_call_with_no_failure_still_writes_nothing() {
        let routes = vec![Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, noted, counts) = drive_call("lane-busy-read-clean", "claudecode", br#"{"tool_name":"Read","tool_input":{}}"#, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("safe answer first", "grace")], "a lane-busy read-only call with no failure must get the safe answer with no note to wait for");
        assert!(noted.is_empty(), "a lane-busy read-only call with no failure must write no note; it wrote {noted:?}");
        assert_eq!(counts, (0, 0), "a lane-busy read-only call with no failure must write no busy or lane-folder object");
    }

    /// HAND-DERIVED: a failed route, then an unusable lane folder, writes the failure and the laneDir object.
    #[test]
    fn a_lane_folder_unusable_after_a_failed_route_records_the_failure_and_the_lane_dir_object() {
        let why = "lane directory C:/x/hook-lanes: denied".to_string();
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Unusable(why)))];
        let (records, ended, noted, (_, lane)) = drive_call("unusable-after-failed", "claudecode", br#"{"tool_name":"Write","tool_input":{}}"#, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("safe answer first", "deadline")], "an unusable lane folder after a route failure must allow the call, the failure waited for to the deadline");
        assert_eq!(noted, ["node-argv"], "an unusable lane folder must still write the route failure gathered before it; it wrote {noted:?}");
        assert_eq!(lane, 1, "an unusable lane folder must count one note in the laneDir object");
    }

    /// A write call's stdin as `harness` sends it: Claude Code's `tool_name`, Copilot CLI's `toolName`.
    fn write_payload(harness: &str) -> Vec<u8> {
        if harness == "copilot_cli" { br#"{"toolName":"create","toolArgs":{}}"#.to_vec() } else { br#"{"tool_name":"Write","tool_input":{}}"#.to_vec() }
    }

    /// HAND-DERIVED: an unusable lane folder lets a write call through with the host's safe answer, one stderr note naming the folder and one lane-dir note, never a busy answer.
    #[test]
    fn an_unusable_lane_folder_allows_a_write_call_with_one_stderr_note_naming_the_folder() {
        for harness in ["claudecode", "copilot_cli"] {
            let why = "lane directory C:/x/hook-lanes: denied".to_string();
            let routes = vec![Err(capture::Failure::NoLane(crate::lanes::LaneError::Unusable(why.clone()))), Err(capture::Failure::NoLane(crate::lanes::LaneError::Unusable(why)))];
            let input = Input::Read { bytes: write_payload(harness), more: false };
            let ((records, ended, noted, (busy, lane)), stderr) = drive_input_stderr("unusable-write", harness, input, routes);
            assert!(matches!(ended, Ended::SafeAnswered));
            assert_eq!(records, [("safe answer first", "grace")], "{harness}: an unusable lane folder must allow a write call with the safe answer, its note waited for only the grace");
            assert_ne!(out::safe_answer(harness, "PreToolUse"), deadline::busy_answer(harness), "{harness}: the safe answer must not be the busy form");
            assert!(noted.is_empty(), "{harness}: an unusable lane folder must write no node route failure; it wrote {noted:?}");
            assert_eq!((busy, lane), (0, 1), "{harness}: an unusable lane folder must count no busy answer and one lane-dir note");
            assert_eq!(stderr.len(), 1, "{harness}: exactly one stderr note; got {stderr:?}");
            assert!(stderr[0].contains("C:/x/hook-lanes"), "{harness}: the stderr note must name the folder; got {:?}", stderr[0]);
        }
    }

    /// HAND-DERIVED: a lane that is only occupied still answers a write call busy, on both hosts, with no stderr note.
    #[test]
    fn an_occupied_lane_still_answers_a_write_call_busy() {
        for harness in ["claudecode", "copilot_cli"] {
            let routes = vec![Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
            let input = Input::Read { bytes: write_payload(harness), more: false };
            let ((records, ended, _, (busy, lane)), stderr) = drive_input_stderr("occupied-write", harness, input, routes);
            assert!(matches!(ended, Ended::SafeAnswered));
            assert_eq!(records, [("busy answer first", "grace")], "{harness}: an occupied lane must answer a write call busy");
            assert_eq!((busy, lane), (1, 0), "{harness}: an occupied lane must count one busy answer and no lane-dir note");
            assert!(stderr.is_empty(), "{harness}: an occupied lane writes no stderr note; got {stderr:?}");
        }
    }

    /// HAND-DERIVED: an unusable lane folder gives a read-only call the safe answer, with the same one lane-dir note.
    #[test]
    fn an_unusable_lane_folder_gives_a_read_only_call_the_safe_answer() {
        let why = "lane directory C:/x/hook-lanes: denied".to_string();
        let routes = vec![Err(capture::Failure::NoLane(crate::lanes::LaneError::Unusable(why.clone()))), Err(capture::Failure::NoLane(crate::lanes::LaneError::Unusable(why)))];
        let (records, ended, noted, (_, lane)) = drive_call("unusable-read", "claudecode", br#"{"tool_name":"Read","tool_input":{}}"#, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("safe answer first", "grace")], "an unusable lane folder must give a read-only call the safe answer, its note waited for only the grace");
        assert!(noted.is_empty(), "an unusable lane folder must write no event, not a node route failure; it wrote {noted:?}");
        assert_eq!(lane, 1, "an unusable lane folder must count one note in the laneDir object");
    }

    /// HAND-DERIVED: a lane-busy call with an unreadable body is busy on Copilot CLI.
    #[test]
    fn a_lane_busy_unreadable_body_is_busy_on_copilot_cli() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, noted, (busy, _)) = drive_call("lane-busy-unreadable-copilot", "copilot_cli", b"not json", routes);
        assert_eq!(deadline::busy_answer("copilot_cli"), deadline::COPILOT_BUSY_ANSWER, "a lane-busy call on copilot_cli must write the Copilot CLI deny form");
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("busy answer first", "deadline")], "a lane-busy call with an unreadable body on copilot_cli must be answered busy; it recorded {records:?}");
        assert_eq!(noted, ["node-argv"], "a lane-busy call with an unreadable body must write the route failure gathered before its lane wait; it wrote {noted:?}");
        assert_eq!(busy, 1, "a lane-busy call with an unreadable body must count its one busy answer in the busy object");
    }

    /// HAND-DERIVED: a lane-busy call with an unreadable body is busy on Claude Code.
    #[test]
    fn a_lane_busy_unreadable_body_is_busy_on_claudecode() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, noted, (busy, _)) = drive_call("lane-busy-unreadable-claude", "claudecode", b"not json", routes);
        assert_eq!(deadline::busy_answer("claudecode"), deadline::BUSY_ANSWER, "a lane-busy call on claudecode must write Claude Code's decision block");
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("busy answer first", "deadline")], "a lane-busy call with an unreadable body on claudecode must be answered busy; it recorded {records:?}");
        assert_eq!(noted, ["node-argv"], "a lane-busy call with an unreadable body must write the route failure gathered before its lane wait; it wrote {noted:?}");
        assert_eq!(busy, 1, "a lane-busy call with an unreadable body must count its one busy answer in the busy object");
    }

    /// HAND-DERIVED: a lane-busy PreToolUse whose stdin was never read is busy on Copilot CLI.
    #[test]
    fn a_lane_busy_unread_stdin_is_busy_on_copilot_cli() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, _, (busy, _)) = drive_input("lane-busy-unread-copilot", "copilot_cli", Input::Untouched, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("busy answer first", "deadline")], "a lane-busy PreToolUse on copilot_cli with unread stdin must be answered busy; it recorded {records:?}");
        assert_eq!(busy, 1, "a lane-busy PreToolUse on copilot_cli with unread stdin must count its one busy answer in the busy object");
    }

    /// HAND-DERIVED: a lane-busy PreToolUse whose stdin was never read is busy on Claude Code.
    #[test]
    fn a_lane_busy_unread_stdin_is_busy_on_claudecode() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, _, (busy, _)) = drive_input("lane-busy-unread-claude", "claudecode", Input::Untouched, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("busy answer first", "deadline")], "a lane-busy PreToolUse on claudecode with unread stdin must be answered busy; it recorded {records:?}");
        assert_eq!(busy, 1, "a lane-busy PreToolUse on claudecode with unread stdin must count its one busy answer in the busy object");
    }

    /// HAND-DERIVED: a lane-busy call with an unreadable body stays safe on codex.
    #[test]
    fn a_lane_busy_unreadable_body_stays_safe_on_codex() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, _, (busy, _)) = drive_call("lane-busy-unreadable-codex", "codex", b"not json", routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("safe answer first", "deadline")], "a lane-busy call with an unreadable body on codex must keep the safe answer; it recorded {records:?}");
        assert_eq!(busy, 0, "a lane-busy call with an unreadable body on codex must count no busy answer");
    }

    /// HAND-DERIVED: a lane-busy read with a readable body keeps its safe answer.
    #[test]
    fn a_lane_busy_readable_body_keeps_its_verdict_on_copilot_cli() {
        let routes = vec![Err(capture::Failure::Exit(1)), Err(capture::Failure::NoLane(crate::lanes::LaneError::Busy))];
        let (records, ended, _, (busy, _)) = drive_call("lane-busy-readable-copilot", "copilot_cli", br#"{"toolName":"view","toolArgs":{}}"#, routes);
        assert!(matches!(ended, Ended::SafeAnswered));
        assert_eq!(records, [("safe answer first", "deadline")], "a lane-busy read on copilot_cli with a readable body must keep the safe answer; it recorded {records:?}");
        assert_eq!(busy, 0, "a lane-busy read on copilot_cli with a readable body must count no busy answer");
    }

    /// The stdin each route was given when `input` was the call's stdin and the routes ended as `routes` say.
    fn stdins_given(name: &str, input: Input, routes: Vec<Result<Outcome, capture::Failure>>) -> Vec<&'static str> {
        let (root, dir) = pointer_dir(name, true);
        let host = Scripted { dir, routes: std::cell::RefCell::new(routes.into()), records: Default::default(), stderr: Default::default(), stdins: Default::default(), cleared: Default::default() };
        let opts = Opts::for_call("copilot_cli", "SessionStart", Instant::now(), None);
        let _ = run_with(&[OsString::from("tg-missing-bin")], input, "test", &opts, &host);
        let _ = std::fs::remove_dir_all(&root);
        host.stdins.take()
    }

    /// The data folders `run_with` asked to clear a notice in, when a route served the call and the folder did or did not hold `hook-broken.json`.
    fn cleared_in(name: &str, with_notice: bool) -> (Vec<String>, String) {
        let (root, dir) = pointer_dir(name, true);
        if with_notice {
            std::fs::write(root.join(notice::FILE_NAME), "{}").unwrap();
        }
        let host = Scripted {
            dir: dir.clone(),
            routes: std::cell::RefCell::new(vec![Ok(Outcome { code: 0 })].into()),
            records: Default::default(),
            stderr: Default::default(),
            stdins: Default::default(),
            cleared: Default::default(),
        };
        let opts = Opts::for_call("codex", "PreToolUse", Instant::now(), None);
        let ended = run_with(&[OsString::from("tg-missing-bin")], Input::Untouched, "test", &opts, &host);
        assert!(matches!(ended, Ended::Served(0)));
        let _ = std::fs::remove_dir_all(&root);
        (host.cleared.take(), dir)
    }

    /// HAND-DERIVED: a route that served with no notice in the data folder asks for nothing to clear, so no lock file is made.
    #[test]
    fn a_served_call_leaves_a_missing_notice_alone() {
        let (cleared, _) = cleared_in("no-notice", false);
        assert!(cleared.is_empty(), "no hook-broken.json is there, yet the call asked to clear it in {cleared:?}");
    }

    /// HAND-DERIVED: a route that served with a notice in the data folder still clears it.
    #[test]
    fn a_served_call_clears_a_notice_that_is_there() {
        let (cleared, dir) = cleared_in("with-notice", true);
        assert_eq!(cleared, [dir], "a notice was there and the call did not clear it");
    }

    /// HAND-DERIVED: ruling 401-F, when every route timed out a write call keeps the safe answer and is never answered busy, whichever host sent it.
    #[test]
    fn every_route_timing_out_gives_a_write_call_the_safe_answer_and_never_busy() {
        let timed_out = || vec![Err(capture::Failure::Timeout(Duration::from_millis(5))), Err(capture::Failure::Timeout(Duration::from_millis(5)))];
        for (harness, payload) in [("copilot_cli", write_payload("copilot_cli")), ("claudecode", write_payload("claudecode"))] {
            let (records, ended, _, (busy, lane)) = drive_call("all-timed-out-write", harness, &payload, timed_out());
            assert!(matches!(ended, Ended::SafeAnswered), "{harness}");
            assert_eq!(records, [("safe answer first", "deadline")], "{harness}: a write call whose routes all timed out must get the safe answer");
            assert_eq!((busy, lane), (0, 0), "{harness}: our own timeout must never answer busy and block the user's work");
        }
    }

    /// HAND-DERIVED: a first route that could not start leaves stdin unread, so the second route inherits it whole.
    #[test]
    fn a_second_route_inherits_stdin_when_the_first_never_started() {
        let started_not = |failure| stdins_given("never-started", Input::Untouched, vec![Err(failure), Ok(Outcome { code: 0 })]);
        let spawn = started_not(capture::Failure::Spawn("no such file".into()));
        assert_eq!(spawn, ["inherit", "inherit"], "a first route that never started must leave stdin to the second");
        let lane = started_not(capture::Failure::NoLane(crate::lanes::LaneError::Busy));
        assert_eq!(lane, ["inherit", "inherit"], "a first route that never ran for want of a lane must leave stdin to the second");
        let none = started_not(capture::Failure::NoCommand);
        assert_eq!(none, ["inherit", "inherit"], "a first route with no command must leave stdin to the second");
    }

    /// HAND-DERIVED: a first route that started may have read stdin, so the second never gets a half input.
    #[test]
    fn a_second_route_gets_no_stdin_when_the_first_started_and_failed() {
        for failure in [capture::Failure::Exit(1), capture::Failure::Signal, capture::Failure::Timeout(Duration::from_millis(5)), capture::Failure::Output("empty")] {
            let label = failure.to_string();
            let given = stdins_given("started-failed", Input::Untouched, vec![Err(failure), Ok(Outcome { code: 0 })]);
            assert_eq!(given, ["inherit", "null"], "a first route that started ({label}) must leave the second no stdin");
        }
    }

    /// HAND-DERIVED: a payload this process read is given to both routes whatever happened to the first.
    #[test]
    fn a_read_payload_goes_to_both_routes() {
        let input = || Input::Read { bytes: b"{}".to_vec(), more: false };
        let given = stdins_given("read-both", input(), vec![Err(capture::Failure::Spawn("x".into())), Ok(Outcome { code: 0 })]);
        assert_eq!(given, ["bytes", "bytes"]);
    }

    #[test]
    fn the_safe_answer_is_written_before_any_notice() {
        let order = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (answered, noted) = (order.clone(), order.clone());
        out::answer_then_record(move || answered.lock().unwrap().push("answer"), move || noted.lock().unwrap().push("notice"), None, out::RecordWait::Grace);
        assert_eq!(*order.lock().unwrap(), ["answer", "notice"]);
    }
}
