//! Runs one Node route with its stdout captured, and judges it: a route is served only if it ended on its own, with exit 0 (or 2 and an answer, a deliberate block), and printed answers the host can parse. The Claude shim's first line, `{"async":true}`, is forwarded at once so the host is released early exactly as it is today; everything else is held until the route is judged, so a crash or garbage never reaches the host.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use crate::lanes::{LaneError, Lanes, Waited, class_of};
use crate::out;
use crate::sys::Group;

/// The marker line the Claude shim prints to detach the host before the hook's real work.
const ASYNC_MARKER: &[u8] = b"{\"async\":true}\n";
/// The most stdout held for judgment, per stream: the 32 MiB the shim's `SHIM_MAX_BUFFER_BYTES` lets through (tests/native_hook_answer_limits.test.ts holds the two equal).
const MAX_CAPTURE: usize = 32 << 20;
/// The least time a guarded call must have left to start a route: node needs more than this to answer, so a guarded call below it is refused as busy instead of run to a timeout.
const RUN_FLOOR: Duration = Duration::from_millis(50);

/// What of this process's stdin a route is given.
pub enum Stdin<'a> {
    Inherit,
    Bytes(&'a [u8]),
    Null,
}

/// A route that was served: its exit code (0, or 2 for a deliberate block).
pub struct Outcome {
    pub code: i32,
}

/// Why a route did not serve.
#[derive(Debug)]
pub enum Failure {
    NoCommand,
    NoLane(LaneError),
    Spawn(String),
    Timeout(Duration),
    Signal,
    Exit(i32),
    Output(&'static str),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::NoCommand => write!(f, "no command to run"),
            Failure::NoLane(why) => write!(f, "no lane: {why}"),
            Failure::Spawn(e) => write!(f, "cannot start: {e}"),
            Failure::Timeout(d) => write!(f, "no answer within {} ms", d.as_millis()),
            Failure::Signal => write!(f, "ended by a signal"),
            Failure::Exit(code) => write!(f, "exited {code}"),
            Failure::Output(what) => write!(f, "stdout was {what}"),
        }
    }
}

/// Whether `bytes` is one or more JSON objects and nothing else (the shim's marker line precedes its answer).
fn is_json_stream(bytes: &[u8]) -> bool {
    let bytes = with_lone_surrogates_replaced(bytes);
    let mut seen = false;
    for item in serde_json::Deserializer::from_slice(&bytes).into_iter::<serde_json::Value>() {
        // No host accepts a bare null, number, string or array as a hook answer.
        if !matches!(item, Ok(serde_json::Value::Object(_))) {
            return false;
        }
        seen = true;
    }
    seen
}

/// Rewrites each unpaired surrogate escape inside a JSON string to `\uFFFD`: serde_json rejects those, ECMA-262 accepts them.
fn with_lone_surrogates_replaced(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut in_string = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if !in_string || b != b'\\' {
            if b == b'"' {
                in_string = !in_string;
            }
            out.push(b);
            i += 1;
            continue;
        }
        let unit = if bytes.get(i + 1) == Some(&b'u') { hex_unit(bytes, i + 2) } else { None };
        if let Some(unit) = unit {
            let low = hex_unit(bytes, i + 8).filter(|_| bytes.get(i + 6..i + 8) == Some(&b"\\u"[..]));
            let is_pair = low.is_some_and(|low| (0xDC00..=0xDFFF).contains(&low));
            if (0xD800..=0xDBFF).contains(&unit) && is_pair {
                out.extend_from_slice(&bytes[i..i + 12]);
                i += 12;
                continue;
            }
            if (0xD800..=0xDFFF).contains(&unit) {
                out.extend_from_slice(b"\\uFFFD");
                i += 6;
                continue;
            }
        }
        let end = (i + 2).min(bytes.len());
        out.extend_from_slice(&bytes[i..end]);
        i = end;
    }
    out
}

/// Reads the four hex digits of a `\u` escape starting at `at`.
fn hex_unit(bytes: &[u8], at: usize) -> Option<u32> {
    let digits = std::str::from_utf8(bytes.get(at..at + 4)?).ok()?;
    u32::from_str_radix(digits, 16).ok()
}

/// Judges a finished route. `held` is stdout past what was already forwarded.
fn judge(code: Option<i32>, held: &[u8], held_err: &[u8], empty_ok: bool) -> Result<i32, Failure> {
    let Some(code) = code else { return Err(Failure::Signal) };
    if code != 0 && code != 2 {
        return Err(Failure::Exit(code));
    }
    if held.iter().all(u8::is_ascii_whitespace) {
        return match (empty_ok, code) {
            (true, 0) => Ok(0),
            // Node never exits 2 by itself: a block that speaks on stderr alone is a deliberate answer.
            (_, 2) if !held_err.iter().all(u8::is_ascii_whitespace) => Ok(2),
            _ => Err(Failure::Output("empty")),
        };
    }
    if !is_json_stream(held) {
        return Err(Failure::Output("not JSON"));
    }
    Ok(code)
}

/// Judges a finished route for `harness` and `event`: [`judge`], except that Claude Code's compaction event may answer in plain text.
fn judge_for(harness: &str, event: &str, code: Option<i32>, held: &[u8], held_err: &[u8]) -> Result<i32, Failure> {
    let verdict = judge(code, held, held_err, out::safe_answer(harness, event).is_empty());
    // Claude Code hands this event's raw stdout to the summarizer, so the session manifest is text, not JSON.
    match verdict {
        Err(Failure::Output("not JSON")) if code == Some(0) && harness == "claudecode" && is_compaction_event(event) => Ok(0),
        other => other,
    }
}

/// Whether `event` is the compaction event, in either spelling: `pre_compact` as the installer writes it, or Claude Code's own `PreCompact`.
fn is_compaction_event(event: &str) -> bool {
    let folded: String = event.chars().filter(|c| !matches!(c, '_' | '-')).map(|c| c.to_ascii_lowercase()).collect();
    folded == "precompact"
}

/// The most stderr a route's block message may carry through.
const STDERR_CAP: u64 = 64 * 1024;

/// Keeps the first `cap` bytes of `pipe` and drains the rest, so a chatty route never stalls on a full pipe.
fn read_capped(mut pipe: impl Read, cap: u64) -> Vec<u8> {
    let mut all = Vec::new();
    let _ = pipe.by_ref().take(cap).read_to_end(&mut all);
    let _ = std::io::copy(&mut pipe, &mut std::io::sink());
    all
}

/// The longest a killed route is waited for; one that outlasts it is left to the job object or PDEATHSIG.
pub const REAP_BOUND: Duration = Duration::from_millis(100);

/// Calls `probe` until it answers or `bound` has passed; `None` when it never did.
fn poll_within<T>(bound: Duration, mut probe: impl FnMut() -> Option<T>) -> Option<T> {
    let end = Instant::now() + bound;
    loop {
        if let Some(found) = probe() {
            return Some(found);
        }
        if Instant::now() >= end {
            return None;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// Kills `child` and waits up to `bound` for it to be reaped; the kill is issued before any wait.
fn kill_and_reap(child: &mut std::process::Child, bound: Duration) {
    let _ = child.kill();
    let _ = poll_within(bound, || matches!(child.try_wait(), Ok(Some(_)) | Err(_)).then_some(()));
}

/// What a route's stdout read ends with: the bytes past the forwarded marker, or that more than `cap` arrived.
type Captured = Result<Vec<u8>, &'static str>;

/// Reads `pipe` to its end so the route never stalls; a stream past `cap` bytes is a failed route.
fn read_pipe(mut pipe: impl Read, cap: usize, done: mpsc::Sender<Captured>) {
    let mut all = Vec::new();
    let mut over = false;
    let mut forwarded = 0;
    let mut chunk = [0u8; 8192];
    while let Ok(n) = pipe.read(&mut chunk) {
        if n == 0 {
            break;
        }
        if all.len() + n <= cap {
            all.extend_from_slice(&chunk[..n]);
        } else {
            over = true;
        }
        if forwarded == 0 && all.starts_with(ASYNC_MARKER) {
            out::emit_partial(std::str::from_utf8(ASYNC_MARKER).unwrap_or(""));
            forwarded = ASYNC_MARKER.len();
        }
    }
    all.drain(..forwarded);
    let _ = done.send(if over { Err("larger than the capture limit") } else { Ok(all) });
}

/// Runs `argv` with `reason` in its environment as [`crate::fallback::REASON_ENV`] and judges the result within `timeout`. On `Ok` the answer is already on stdout.
/// The one reap a route gets: [`kill_and_reap`] bounded by [`REAP_BOUND`].
fn reap(child: &mut std::process::Child) {
    reap_by(child, kill_and_reap);
}

/// What a timed-out or failed route gets: its whole group ended, then the one reap of its direct child.
fn reap_route(child: &mut std::process::Child, group: &Group) {
    reap_route_by(child, group, crate::sys::end_group);
}

/// [`reap_route`] with the group's end passed in, so a row can see what the route's end is handed.
fn reap_route_by(child: &mut std::process::Child, group: &Group, end: impl FnOnce(&Group)) {
    end(group);
    reap(child);
}

/// Hands `how` the child and the bound a reap is allowed, which is [`REAP_BOUND`] and nothing else.
fn reap_by(child: &mut std::process::Child, how: impl FnOnce(&mut std::process::Child, Duration)) {
    how(child, REAP_BOUND);
}

/// A route's child and its group, owned from spawn until settled: any exit before that ends and reaps it.
struct RouteChild {
    child: std::process::Child,
    group: Option<Group>,
}

impl RouteChild {
    fn adopt(child: std::process::Child) -> RouteChild {
        let group = crate::sys::adopt_child(&child);
        RouteChild { child, group: Some(group) }
    }

    /// The route ended on its own: its group is released and closed, so what it started keeps running.
    fn settle(&mut self) {
        if let Some(group) = self.group.take() {
            let _ = crate::sys::release_group(&group);
            crate::sys::close_group(group);
        }
    }
}

impl Drop for RouteChild {
    fn drop(&mut self) {
        let Some(group) = self.group.take() else { return };
        // Ends the group before reaping the leader: reaping frees the pid that names the group.
        reap_route(&mut self.child, &group);
        crate::sys::close_group(group);
    }
}

/// Held from clearing inheritance flags until the child exists, so two runs never interleave those steps.
pub(crate) static SPAWN: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// What a run saw, kept so a test failure can name its evidence: the wait that ended the stdout read, the status, the bytes.
#[derive(Debug, Default)]
pub struct Trace {
    pub stdout_ended_by: &'static str,
    pub status: Option<Option<i32>>,
    pub stdout_bytes: Option<usize>,
    pub stderr_bytes: Option<usize>,
}

/// The timeout a call was given and the instant that timeout ends, shared by its lane wait and its run.
#[derive(Clone, Copy)]
struct Budget {
    timeout: Duration,
    end: Instant,
}

impl Failure {
    /// A lane that stayed busy: the route never ran, so it is not a broken route and nothing is recorded for it.
    pub fn is_busy_lane(&self) -> bool {
        matches!(self, Failure::NoLane(LaneError::Busy))
    }

    /// A route that never ran for want of a lane, busy or unusable: it is not a broken route, so nothing is recorded as one.
    pub fn is_lane_refusal(&self) -> bool {
        matches!(self, Failure::NoLane(_))
    }

    /// The reason the lane folder could not be used, when that is why no lane was taken.
    pub fn unusable_lane(&self) -> Option<String> {
        match self {
            Failure::NoLane(LaneError::Unusable(why)) => Some(why.clone()),
            _ => None,
        }
    }
}

/// What a route call ended with: the route ran, or the resident server answered while the call waited for a lane.
pub enum Routed {
    Ran(Outcome),
    Answered(i32),
}

#[cfg(test)]
pub fn exec(lanes: &Lanes, argv: &[OsString], stdin: Stdin, reason: &str, timeout: Duration, harness: &str, event: &str) -> Result<Routed, Failure> {
    exec_between(lanes, argv, stdin, reason, timeout, harness, event, &sleep_poll)
}

/// Like `exec`, but each lane poll is spent by `between`, which may return the server's answer and end the wait.
#[allow(clippy::too_many_arguments)]
pub fn exec_between(
    lanes: &Lanes,
    argv: &[OsString],
    stdin: Stdin,
    reason: &str,
    timeout: Duration,
    harness: &str,
    event: &str,
    between: &dyn Fn(Duration, Instant) -> Option<i32>,
) -> Result<Routed, Failure> {
    exec_within(lanes, argv, stdin, reason, Budget { timeout, end: Instant::now() + timeout }, harness, event, between)
}

/// The lane poll with no server to retry: it only sleeps its pause.
pub fn sleep_poll(pause: Duration, _end: Instant) -> Option<i32> {
    std::thread::sleep(pause);
    None
}

/// Waits for a lane, then runs `argv` with what the wait left of the budget, so the lane wait and the run share one deadline.
#[allow(clippy::too_many_arguments)]
fn exec_within(
    lanes: &Lanes,
    argv: &[OsString],
    stdin: Stdin,
    reason: &str,
    budget: Budget,
    harness: &str,
    event: &str,
    between: &dyn Fn(Duration, Instant) -> Option<i32>,
) -> Result<Routed, Failure> {
    // Held until exec_traced returns; its reap ends the node process or gives up after REAP_BOUND.
    let _lane = match lanes.acquire_while(class_of(event), budget.end, &|pause| between(pause, budget.end)).map_err(Failure::NoLane)? {
        Waited::Lane(lane) => lane,
        Waited::Answer(code) => return Ok(Routed::Answered(code)),
    };
    let left = budget.end.saturating_duration_since(Instant::now());
    // A call the deadline policy refuses as busy (a write, a shell the guard cannot clear) never runs unchecked for want of time: with under RUN_FLOOR left it gets the busy a later lane poll would have given, and no route failure.
    let payload = match &stdin {
        Stdin::Bytes(bytes) => Some(*bytes),
        Stdin::Inherit | Stdin::Null => None,
    };
    if left < RUN_FLOOR && crate::deadline::lost_answer(harness, event, payload) == crate::deadline::Deadline::Busy {
        return Err(Failure::NoLane(LaneError::Busy));
    }
    let handed = budget.timeout.min(left);
    exec_traced(argv, stdin, reason, handed, harness, event, &mut Trace::default()).map(Routed::Ran)
}

/// Forwards held stderr, waiting at most `wait`; a host that stops reading must not stall the call.
fn forward_stderr(held_err: Vec<u8>, wait: Duration) {
    out::stderr_held(&held_err, wait);
}

#[rustfmt::skip]
fn exec_traced(
    argv: &[OsString], stdin: Stdin, reason: &str, timeout: Duration, harness: &str, event: &str,
    trace: &mut Trace,
) -> Result<Outcome, Failure> {
    let Some((program, args)) = argv.split_first() else { return Err(Failure::NoCommand) };
    let end = Instant::now() + timeout;
    let mut cmd = Command::new(program);
    cmd.args(args).env(crate::fallback::REASON_ENV, reason).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.stdin(match stdin {
        Stdin::Inherit => Stdio::inherit(),
        Stdin::Bytes(_) => Stdio::piped(),
        Stdin::Null => Stdio::null(),
    });
    crate::sys::guard_child(&mut cmd);
    // One thread clearing inherit flags while another spawns hands that child dead stdio (exit 0, no output).
    let spawning = SPAWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    crate::sys::stop_handle_inheritance();
    let spawned = cmd.spawn().map_err(|e| Failure::Spawn(e.to_string()));
    drop(spawning);
    // Any exit before settle() ends and reaps the route; a descendant that left its group is not chased.
    let mut route = RouteChild::adopt(spawned?);
    let child = &mut route.child;
    if let (Some(mut pipe), Stdin::Bytes(bytes)) = (child.stdin.take(), &stdin) {
        let payload = bytes.to_vec();
        // A child that exits without reading closes the pipe early; its exit code and answer still stand.
        std::thread::spawn(move || {
            let _ = pipe.write_all(&payload);
        });
    }
    // stderr is held, never inherited: a broken route's loader noise must not reach the host.
    let (err_tx, err_rx) = mpsc::channel();
    match child.stderr.take() {
        Some(pipe) => {
            std::thread::spawn(move || {
                let _ = err_tx.send(read_capped(pipe, STDERR_CAP));
            });
        }
        None => drop(err_tx),
    }
    let (tx, rx) = mpsc::channel();
    match child.stdout.take() {
        Some(pipe) => {
            std::thread::spawn(move || read_pipe(pipe, MAX_CAPTURE, tx));
        }
        None => drop(tx),
    }
    let left = |end: Instant| end.saturating_duration_since(Instant::now());
    let held = match rx.recv_timeout(left(end)) {
        Ok(Ok(bytes)) => {
            trace.stdout_ended_by = "the stdout reader finished";
            trace.stdout_bytes = Some(bytes.len());
            bytes
        }
        Ok(Err(what)) => return Err(Failure::Output(what)),
        Err(mpsc::RecvTimeoutError::Timeout) => return Err(Failure::Timeout(timeout)),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            trace.stdout_ended_by = "the stdout reader was gone without an answer";
            Vec::new()
        }
    };
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if left(end).is_zero() => return Err(Failure::Timeout(timeout)),
            Ok(None) => std::thread::sleep(Duration::from_millis(2)),
            Err(e) => return Err(Failure::Spawn(format!("lost track of the child: {e}"))),
        }
    };
    // The route ended by itself, so what it started (the hook server) is left running; a failed release changes no answer.
    route.settle();
    // Only a served route (exit 0 or a deliberate 2) passes stderr on; the wait ends with the pipe or the deadline.
    let held_err = if matches!(status.code(), Some(0 | 2)) {
        err_rx.recv_timeout(left(end)).unwrap_or_default()
    } else {
        Vec::new()
    };
    trace.status = Some(status.code());
    trace.stderr_bytes = Some(held_err.len());
    let code = judge_for(harness, event, status.code(), &held, &held_err)?;
    out::emit(&String::from_utf8_lossy(&held));
    forward_stderr(held_err, left(end));
    Ok(Outcome { code })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// How long a test waits on an event (a pidfile, a process ending); a cap that only a broken run reaches.
    const BACKSTOP: Duration = Duration::from_secs(60);

    #[test]
    fn only_a_parseable_answer_from_an_ordinary_ending_is_served() {
        assert_eq!(judge(Some(0), b"{}", b"", false).unwrap(), 0);
        assert_eq!(judge(Some(0), b"{\"a\":1}\n{\"b\":2}", b"", false).unwrap(), 0);
        assert_eq!(judge(Some(2), b"{\"decision\":\"deny\"}", b"", false).unwrap(), 2);
        assert!(matches!(judge(None, b"{}", b"", false), Err(Failure::Signal)));
        assert!(matches!(judge(Some(7), b"{}", b"", false), Err(Failure::Exit(7))));
        assert!(matches!(judge(Some(1), b"{}", b"", false), Err(Failure::Exit(1))));
        assert!(matches!(judge(Some(0), b"hello", b"", false), Err(Failure::Output(_))));
        assert!(matches!(judge(Some(0), b"{} junk", b"", false), Err(Failure::Output(_))));
        assert!(matches!(judge(Some(0), b"", b"", false), Err(Failure::Output("empty"))));
        assert_eq!(judge(Some(0), b"{\"decision\":\"deny\"}", b"", false).unwrap(), 0);
        assert_eq!(judge(Some(0), b"", b"", true).unwrap(), 0);
    }

    #[test]
    fn an_answer_that_is_not_a_json_object_is_a_failed_route() {
        for bad in [&b"null"[..], b"3", b"\"text\"", b"[]", b"true", b"{}\nnull", b"[{}]"] {
            let verdict = judge(Some(0), bad, b"", false);
            assert!(matches!(verdict, Err(Failure::Output("not JSON"))), "{bad:?}: {verdict:?}");
            assert!(matches!(judge(Some(2), bad, b"", false), Err(Failure::Output("not JSON"))));
        }
        assert!(matches!(judge(Some(2), b"", b"", true), Err(Failure::Output("empty"))));
    }

    #[test]
    fn a_lone_surrogate_escape_in_an_object_answer_is_still_json() {
        // FORMAT-DERIVED: ECMA-262 JSON.parse accepts a lone \uD800 escape that Node's JSON.stringify emits.
        assert!(is_json_stream(b"{\"a\":\"\\ud800\"}"));
        assert!(is_json_stream(b"{\"a\":\"\\udc00 x\"}"));
        assert!(is_json_stream(b"{\"a\":\"\\\\ud800\"}"));
        assert!(!is_json_stream(b"\"\\ud800\""));
    }

    #[test]
    fn exit_two_blocks_only_when_it_carries_a_message_or_a_decision() {
        // The guard forms (sh, PowerShell, cmd) apply the same rule: a silent exit 2 is a crash, not a block.
        assert!(matches!(judge(Some(2), b"", b"", false), Err(Failure::Output("empty"))));
        assert!(matches!(judge(Some(2), b"\n", b" \r\n", true), Err(Failure::Output("empty"))));
        assert_eq!(judge(Some(2), b"", b"blocked: use the other command\n", false).unwrap(), 2);
        assert_eq!(judge(Some(2), b"{\"decision\":\"deny\"}", b"", false).unwrap(), 2);
    }

    #[test]
    fn a_capped_stream_keeps_its_head_and_is_read_to_the_end() {
        let data = vec![b'x'; 1000];
        let mut reader = std::io::Cursor::new(data);
        let kept = read_capped(&mut reader, 100);
        assert_eq!(kept.len(), 100);
        assert_eq!(reader.position(), 1000, "the rest of the stream was left unread");
    }

    /// Child for the next test: `--ignored --exact <this>` writes past the stderr cap, answers `{}`, exit 0.
    #[test]
    #[ignore = "only runs as the chatty child of the test below"]
    fn chatty_child() {
        if !std::env::args().any(|a| a == "capture::tests::chatty_child") {
            return;
        }
        let block = [b'e'; 8192];
        let mut err = std::io::stderr();
        for _ in 0..(STDERR_CAP as usize / block.len() * 4) {
            // A reader that closed its end early makes this fail, and the child then exits 101, not 0.
            err.write_all(&block).expect("stderr was closed by the reader");
        }
        println!("{{}}");
    }

    /// Child of the test below: a lone stderr byte, then 256 KiB that blocks unless the forward is bounded.
    #[test]
    #[ignore = "only runs as the stalled-forward child of the test below"]
    fn stderr_forward_child() {
        if !std::env::args().any(|a| a == "capture::tests::stderr_forward_child") {
            return;
        }
        let _ = std::io::stderr().write_all(b"x");
        // On Unix the route is `sh`, which every host has; `node` is not on a bare Linux PATH, and a spawn that fails there made the child print `served=false`.
        let argv: Vec<OsString> = if cfg!(windows) {
            let route = "process.stderr.write(Buffer.alloc(262144, 120)); process.stdout.write('{}')";
            vec!["node".into(), "-e".into(), route.into()]
        } else {
            vec!["sh".into(), "-c".into(), "head -c 262144 /dev/zero >&2; printf '{}'".into()]
        };
        let deadline = Duration::from_secs(5);
        let mut trace = Trace::default();
        let got = exec_traced(&argv, Stdin::Null, "test", deadline, "claudecode", "pre_tool_use", &mut trace);
        println!("OUTCOME served={}", got.is_ok());
        // A later stderr write must return within the deadline while the host still does not read.
        let (probe_tx, probe_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = crate::out::stderr_diagnostic(b"x");
            let _ = probe_tx.send(());
        });
        println!("PROBE returned={}", probe_rx.recv_timeout(deadline).is_ok());
    }

    /// A stderr forward the host never reads must end at the call's deadline, not at the backstop.
    #[test]
    fn a_stderr_forward_the_host_never_reads_ends_at_the_call_deadline() {
        // Spawned under SPAWN as exec_traced does: a concurrent inherit-flag clear hands this child dead stdio.
        let spawning = SPAWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "capture::tests::stderr_forward_child", "--nocapture"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        drop(spawning);
        // Held open and unread, as a stalled host leaves it; dropping it gives EPIPE, a wrong-reason pass.
        let _unread_stderr = child.stderr.take();
        let exited = poll_within(BACKSTOP, || child.try_wait().ok().flatten()).is_some();
        if !exited {
            let _ = child.kill();
        }
        let status = child.wait().unwrap();
        let mut stdout = String::new();
        if let Some(mut pipe) = child.stdout.take() {
            let _ = pipe.read_to_string(&mut stdout);
        }
        assert!(exited, "the call ran past its deadline: the forward of its stderr was still blocked after {BACKSTOP:?}");
        assert!(status.success() && stdout.contains("OUTCOME served=true"), "child {status:?} printed: {stdout}");
        assert!(stdout.contains("PROBE returned=true"), "a later stderr write blocked behind the stalled forward: {stdout}");
    }

    #[test]
    fn an_empty_stderr_forward_takes_no_stderr_lock() {
        // Another thread holds std's stderr lock; a forward of nothing must still return at once.
        let held = std::io::stderr().lock();
        let (done_tx, done_rx) = mpsc::channel();
        std::thread::spawn(move || {
            forward_stderr(Vec::new(), BACKSTOP * 2);
            let _ = done_tx.send(());
        });
        let returned = done_rx.recv_timeout(BACKSTOP).is_ok();
        drop(held);
        assert!(returned, "an empty forward waited for std's stderr lock");
    }

    /// Lanes in a directory of one test's own, removed when the guard drops, so no other test's holders count against it.
    struct TestLanes {
        lanes: Lanes,
        dir: std::path::PathBuf,
    }

    impl std::ops::Deref for TestLanes {
        type Target = Lanes;
        fn deref(&self) -> &Lanes {
            &self.lanes
        }
    }

    impl Drop for TestLanes {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn lanes_for(name: &str) -> TestLanes {
        let dir = std::env::temp_dir().join(format!("tg-cap-lanes-{name}-{}", std::process::id()));
        TestLanes { lanes: Lanes::under(Some(dir.display().to_string())), dir }
    }

    #[test]
    #[ignore = "only runs as the started child of the lane test below"]
    fn marker_child() {
        let Some(path) = std::env::args().find_map(|a| a.strip_prefix("marker=").map(String::from)) else { return };
        std::fs::write(path, b"started").expect("write the marker");
    }

    /// HAND-DERIVED: with both ordinary lanes held, an ordinary route starts no process.
    #[test]
    fn an_ordinary_route_with_both_lanes_held_starts_no_process() {
        let lanes = lanes_for("both-lanes-held");
        let held: Vec<_> = (0..crate::lanes::ORDINARY_LANES).map(|_| lanes.acquire(crate::lanes::Class::Ordinary, Instant::now()).expect("an ordinary lane is free")).collect();
        let marker = std::env::temp_dir().join(format!("tg-cap-lanes-marker-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let argv = vec![
            std::env::current_exe().expect("the test binary path").into_os_string(),
            OsString::from("--ignored"),
            OsString::from("--exact"),
            OsString::from("capture::tests::marker_child"),
            OsString::from(format!("marker={}", marker.display())),
        ];
        let got = exec(&lanes, &argv, Stdin::Null, "test", Duration::ZERO, "claudecode", "PostToolUse").err();
        assert!(matches!(got, Some(Failure::NoLane(_))), "an ordinary route with both lanes held returned {got:?}, not NoLane");
        assert!(!marker.exists(), "an ordinary route with both lanes held started a process");
        drop(held);
        let _ = std::fs::remove_file(&marker);
    }

    /// The route the lane-wait rows run: `marker_child`, which writes `marker` and exits.
    fn marker_route_argv(marker: &std::path::Path) -> Vec<OsString> {
        vec![
            std::env::current_exe().expect("the test binary path").into_os_string(),
            OsString::from("--ignored"),
            OsString::from("--exact"),
            OsString::from("capture::tests::marker_child"),
            OsString::from(format!("marker={}", marker.display())),
        ]
    }

    /// HAND-DERIVED: with both ordinary lanes held, a lane wait whose poll answers on its third poll returns that answer and starts no route.
    #[test]
    fn a_lane_wait_returns_the_answer_given_on_its_third_poll() {
        // A failure ceiling only: the answer on poll 3 ends the wait long before it.
        const ANSWER_CEILING: Duration = Duration::from_secs(600);
        let lanes = lanes_for("answer-on-third-poll");
        let held: Vec<_> = (0..crate::lanes::ORDINARY_LANES).map(|_| lanes.acquire(crate::lanes::Class::Ordinary, Instant::now()).expect("an ordinary lane is free")).collect();
        let marker = std::env::temp_dir().join(format!("tg-cap-answer-marker-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let polls = std::cell::Cell::new(0u32);
        let between = |_: Duration, _: Instant| {
            polls.set(polls.get() + 1);
            (polls.get() == 3).then_some(7)
        };
        let got = exec_between(&lanes, &marker_route_argv(&marker), Stdin::Null, "test", ANSWER_CEILING, "claudecode", "PostToolUse", &between);
        assert!(matches!(got, Ok(Routed::Answered(7))), "a lane wait answered on poll 3 did not return Answered(7)");
        assert_eq!(polls.get(), 3, "the lane wait asked the between step {} times, not 3", polls.get());
        assert!(!marker.exists(), "a lane wait that was answered started a route");
        drop(held);
        let _ = std::fs::remove_file(&marker);
    }

    /// HAND-DERIVED: with both ordinary lanes held and no server answer, the wait ends at its deadline with NoLane(Busy) and starts no route.
    #[test]
    fn a_lane_wait_with_no_answer_ends_busy_at_its_deadline() {
        let lanes = lanes_for("no-answer-deadline");
        let held: Vec<_> = (0..crate::lanes::ORDINARY_LANES).map(|_| lanes.acquire(crate::lanes::Class::Ordinary, Instant::now()).expect("an ordinary lane is free")).collect();
        let marker = std::env::temp_dir().join(format!("tg-cap-deadline-marker-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let between = |_: Duration, _: Instant| None::<i32>;
        let got = exec_between(&lanes, &marker_route_argv(&marker), Stdin::Null, "test", Duration::from_millis(50), "claudecode", "PostToolUse", &between);
        assert!(matches!(got, Err(Failure::NoLane(LaneError::Busy))), "a lane wait with no answer did not end NoLane(Busy)");
        assert!(!marker.exists(), "a lane wait that ended busy started a route");
        drop(held);
        let _ = std::fs::remove_file(&marker);
    }

    /// HAND-DERIVED: with a free lane the call takes it at once, so the between step is never asked and no answer is returned.
    #[test]
    fn a_free_lane_is_taken_without_asking_the_server() {
        let lanes = lanes_for("free-lane-no-ask");
        let marker = std::env::temp_dir().join(format!("tg-cap-free-marker-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let polls = std::cell::Cell::new(0u32);
        let between = |_: Duration, _: Instant| {
            polls.set(polls.get() + 1);
            Some(9)
        };
        let got = exec_between(&lanes, &marker_route_argv(&marker), Stdin::Null, "test", BACKSTOP, "claudecode", "PostToolUse", &between);
        assert_eq!(polls.get(), 0, "a free lane still asked the between step {} times, not 0", polls.get());
        assert!(!matches!(got, Ok(Routed::Answered(_))), "a free lane returned a server answer");
        let _ = std::fs::remove_file(&marker);
    }

    fn run_traced(argv: &[OsString]) -> (Result<Outcome, Failure>, Trace) {
        let mut trace = Trace::default();
        let got = exec_traced(argv, Stdin::Null, "test", BACKSTOP, "claudecode", "pre_tool_use", &mut trace);
        (got, trace)
    }

    #[test]
    fn a_route_writing_past_the_stderr_cap_is_served_when_it_exits() {
        let me = std::env::current_exe().unwrap().into_os_string();
        let test = "capture::tests::chatty_child".into();
        let argv = vec![me, "--ignored".into(), "--exact".into(), test, "--nocapture".into()];
        // Without a drain the reader closes at the cap: the child's write fails and it exits 101, not 0.
        // The harness prints its own header on stdout, so a child that ended on exit 0 is judged "not JSON":
        // that verdict is only reachable after the child exited and its stderr was drained.
        let (got, trace) = run_traced(&argv);
        match got {
            Err(Failure::Timeout(_)) => panic!("the route stalled on its full stderr pipe: {trace:?}"),
            Err(Failure::Output(what)) => assert_eq!(what, "not JSON", "not ended on exit 0: {trace:?}"),
            Err(other) => panic!("expected a judged exit 0, got: {other}: {trace:?}"),
            Ok(_) => panic!("the harness header cannot be a JSON answer"),
        }
    }

    #[test]
    fn routes_started_together_each_get_their_own_stdio() {
        let me = std::env::current_exe().unwrap().into_os_string();
        let argv = vec![me, "--list".into()];
        let runs: Vec<_> = (0..8)
            .map(|_| {
                let argv = argv.clone();
                std::thread::spawn(move || {
                    let (got, trace) = run_traced(&argv);
                    (matches!(got, Err(Failure::Output("not JSON"))), format!("{:?} {trace:?}", got.err()))
                })
            })
            .collect();
        for run in runs {
            let (listed, seen) = run.join().unwrap();
            assert!(listed, "a started route lost its stdout: {seen}");
        }
    }

    fn captured(bytes: &[u8], cap: usize) -> Captured {
        let (tx, rx) = mpsc::channel();
        read_pipe(std::io::Cursor::new(bytes.to_vec()), cap, tx);
        rx.recv().unwrap()
    }

    #[test]
    fn a_stdout_stream_up_to_the_cap_is_kept_whole() {
        let json = b"{\"a\":1}\n{\"b\":2}\n";
        assert_eq!(captured(json, json.len()), Ok(json.to_vec()));
    }

    #[test]
    fn a_stdout_stream_one_byte_past_the_cap_is_a_failed_route_not_a_cut_answer() {
        // A cut that lands on a complete JSON value would otherwise judge as a valid answer.
        let json = b"{\"a\":1}\n{\"b\":2}\n";
        assert_eq!(captured(json, json.len() - 1), Err("larger than the capture limit"));
        let cut = judge(Some(0), &json[..8], b"", false);
        assert!(matches!(cut, Ok(0)), "the cut prefix alone is a valid answer");
    }

    #[test]
    fn an_over_cap_stream_is_still_read_to_its_end() {
        let big = vec![b'x'; 3 * 8192 + 5];
        assert_eq!(captured(&big, 8192), Err("larger than the capture limit"));
    }

    #[test]
    fn an_empty_answer_serves_only_where_the_safe_answer_is_empty() {
        assert_eq!(judge(Some(0), b"", b"", true).unwrap(), 0);
    }

    #[test]
    fn a_probe_that_never_answers_is_given_up_on_within_its_bound() {
        let (tx, rx) = mpsc::channel();
        // owner: this test; the thread ends with the test process if the bound were ignored
        std::thread::spawn(move || {
            let _ = tx.send(poll_within(Duration::from_millis(50), || None::<()>));
        });
        let got = rx.recv_timeout(Duration::from_secs(10)).expect("poll_within outlived its bound");
        assert!(got.is_none());
        let mut calls = 0;
        let third = poll_within(Duration::from_secs(10), || {
            calls += 1;
            (calls == 3).then_some(calls)
        });
        assert_eq!(third, Some(3));
    }

    /// The pidfile of the calling test, named after its own function path, so no two tests share one.
    macro_rules! own_pidfile {
        () => {{
            fn marker() {}
            pidfile_for(std::any::type_name_of_val(&marker))
        }};
    }

    /// The sidecar holding a pidfile's process identity; written before the pidfile, so a visible pidfile always has one.
    fn identity_file(pidfile: &std::path::Path) -> std::path::PathBuf {
        std::path::PathBuf::from(format!("{}.started", pidfile.display()))
    }

    /// Writes the identity of `pid` beside `pidfile`; a process whose identity cannot be read leaves none, so the reaper will not kill it.
    fn record_identity(pidfile: &std::path::Path, pid: u32) {
        if let Some(identity) = crate::sys::process_identity(pid) {
            let _ = std::fs::write(identity_file(pidfile), identity);
        }
    }

    /// Maps a function path to a pidfile name; tests share one process id, so the path is the key.
    fn pidfile_for(path: &str) -> std::path::PathBuf {
        let name: String = path.chars().map(|c| if c.is_alphanumeric() { c } else { '-' }).collect();
        std::env::temp_dir().join(format!("tg-cap-{name}-{}.pid", std::process::id()))
    }

    /// HAND-DERIVED: a call whose deadline has already passed when its lane is taken hands its run none of its timeout.
    #[test]
    fn the_run_is_handed_what_the_lane_wait_left_of_the_deadline() {
        let pidfile = own_pidfile!();
        // Ends the hanging child by its recorded pid however this test ends, so a red row leaves nothing running.
        let _reap = ReapRecordedChild(pidfile.clone());
        let me = std::env::current_exe().unwrap().into_os_string();
        let argv = vec![me, "--ignored".into(), "--exact".into(), "capture::tests::hang_child".into(), format!("pidfile={}", pidfile.display()).into()];
        let lanes = lanes_for("lane-wait-charged");
        let budget = Budget { timeout: Duration::from_millis(50), end: Instant::now() };
        let got = exec_within(&lanes, &argv, Stdin::Null, "t", budget, "grok", "pre_tool_use", &sleep_poll);
        assert!(matches!(&got, Err(Failure::Timeout(handed)) if handed.is_zero()), "the run was handed more than zero after the lane wait used the whole deadline");
    }

    const WRITE_CALL: &[u8] = br#"{"tool_name":"Write","tool_input":{"file_path":"a.txt","content":"x"}}"#;
    const READ_CALL: &[u8] = br#"{"tool_name":"Read","tool_input":{"file_path":"a.txt"}}"#;
    const CLEARED_SHELL_CALL: &[u8] = br#"{"tool_name":"Bash","tool_input":{"command":"echo hi"}}"#;

    /// HAND-DERIVED: a guarded write that gets its lane with no time left is refused as busy and starts no route, as it would one poll later.
    #[test]
    fn a_guarded_write_that_gets_its_lane_with_no_time_left_is_busy_and_starts_no_route() {
        let pidfile = own_pidfile!();
        let _reap = ReapRecordedChild(pidfile.clone());
        let me = std::env::current_exe().unwrap().into_os_string();
        let argv = vec![me, "--ignored".into(), "--exact".into(), "capture::tests::hang_child".into(), format!("pidfile={}", pidfile.display()).into()];
        let lanes = lanes_for("late-write");
        let budget = Budget { timeout: Duration::from_millis(50), end: Instant::now() };
        let got = exec_within(&lanes, &argv, Stdin::Bytes(WRITE_CALL), "t", budget, "claudecode", "PreToolUse", &sleep_poll);
        assert!(matches!(&got, Err(f) if f.is_busy_lane()), "a late guarded write was not refused as busy: {:?}", got.err());
        assert!(!pidfile.exists(), "a late guarded write started its route");
    }

    /// HAND-DERIVED: a guarded write with plenty of time left runs its route as before.
    #[test]
    fn a_guarded_write_with_time_left_runs_its_route() {
        let lanes = lanes_for("timely-write");
        let marker = std::env::temp_dir().join(format!("tg-cap-timely-marker-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let budget = Budget { timeout: BACKSTOP, end: Instant::now() + BACKSTOP };
        let got = exec_within(&lanes, &marker_route_argv(&marker), Stdin::Bytes(WRITE_CALL), "t", budget, "claudecode", "PreToolUse", &sleep_poll);
        assert!(!matches!(&got, Err(f) if f.is_lane_refusal()), "a timely guarded write was refused for want of a lane");
        assert!(marker.exists(), "a timely guarded write never ran its route");
        let _ = std::fs::remove_file(&marker);
    }

    /// HAND-DERIVED: a read, a shell the walk guard clears, and a write on a host with no busy answer keep the run they were handed (a timeout), at the same moment.
    #[test]
    fn calls_the_guard_never_refuses_keep_their_present_answer_when_no_time_is_left() {
        let calls: [(&str, &[u8]); 3] = [("claudecode", READ_CALL), ("claudecode", CLEARED_SHELL_CALL), ("grok", WRITE_CALL)];
        for (n, (harness, payload)) in calls.into_iter().enumerate() {
            let pidfile = std::env::temp_dir().join(format!("tg-cap-keep-{n}-{}.pid", std::process::id()));
            let _reap = ReapRecordedChild(pidfile.clone());
            let me = std::env::current_exe().unwrap().into_os_string();
            let argv = vec![me, "--ignored".into(), "--exact".into(), "capture::tests::hang_child".into(), format!("pidfile={}", pidfile.display()).into()];
            let lanes = lanes_for(&format!("keep-{n}"));
            let budget = Budget { timeout: Duration::from_millis(50), end: Instant::now() };
            let got = exec_within(&lanes, &argv, Stdin::Bytes(payload), "t", budget, harness, "PreToolUse", &sleep_poll);
            assert!(matches!(&got, Err(Failure::Timeout(_))), "row {n} ({harness}) no longer ends as a timeout: {:?}", got.err());
        }
    }

    /// HAND-DERIVED: a stdout of 9 MiB, over the old 8 MiB limit and under the shim's 32 MiB, is kept whole.
    #[test]
    fn a_nine_mib_answer_is_kept_whole() {
        let big = vec![b'x'; 9 << 20];
        assert_eq!(captured(&big, MAX_CAPTURE).map(|kept| kept.len()), Ok(big.len()));
    }

    /// Hanging child for the next test: `--ignored --exact <this> pidfile=<path>` writes its pid, then hangs.
    #[test]
    #[ignore = "only runs as the hanging child of the kill tests below"]
    fn hang_child() {
        let Some(path) = std::env::args().find_map(|a| a.strip_prefix("pidfile=").map(String::from)) else { return };
        record_identity(std::path::Path::new(&path), std::process::id());
        std::fs::write(path, std::process::id().to_string()).unwrap();
        // Outlives BACKSTOP, so an unkilled child fails the tests waiting on it.
        std::thread::sleep(Duration::from_secs(120));
    }

    /// Ends the process whose pid `hang_child` wrote to the file, if it is still running, and removes the file.
    struct ReapRecordedChild(std::path::PathBuf);

    impl Drop for ReapRecordedChild {
        fn drop(&mut self) {
            let recorded = std::fs::read_to_string(&self.0).ok().and_then(|t| t.trim().parse::<u32>().ok());
            let identity = std::fs::read_to_string(identity_file(&self.0)).ok().map(|t| t.trim().to_owned());
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_file(identity_file(&self.0));
            let Some(pid) = recorded.filter(|&pid| !process_is_gone(pid)) else { return };
            match (identity, crate::sys::process_identity(pid)) {
                (Some(recorded_identity), Some(live_identity)) if recorded_identity == live_identity => kill_pid(pid),
                _ => eprintln!("ReapRecordedChild: pid {pid} is alive but its identity is not the recorded child's; left running"),
            }
        }
    }

    /// Kills `pid` with the platform's own tool, since this crate adds no `unsafe`.
    fn kill_pid(pid: u32) {
        #[cfg(unix)]
        let mut kill = Command::new("kill");
        #[cfg(unix)]
        kill.args(["-9", &pid.to_string()]);
        #[cfg(windows)]
        let mut kill = Command::new("taskkill");
        #[cfg(windows)]
        kill.args(["/PID", &pid.to_string(), "/T", "/F"]);
        let _ = kill.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }

    /// HAND-DERIVED: a pidfile that names a live process whose identity is not the recorded one leaves that process running.
    #[test]
    fn a_reused_pid_is_left_running_by_the_reaper() {
        struct EndChild(std::process::Child);
        impl Drop for EndChild {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let pidfile = own_pidfile!();
        let other_file = pidfile.with_extension("other");
        let other = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "capture::tests::hang_child"])
            .arg(format!("pidfile={}", other_file.display()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut other = EndChild(other);
        // The recorded child is an earlier holder of the pid below. Its identity is made from the live one plus a digit, because a real second process can share the start time: Linux counts it in ticks of 10 ms.
        let earlier = format!("{}0", crate::sys::process_identity(other.0.id()).unwrap());
        std::fs::write(identity_file(&pidfile), earlier).unwrap();
        std::fs::write(&pidfile, other.0.id().to_string()).unwrap();
        drop(ReapRecordedChild(pidfile.clone()));
        let still_running = other.0.try_wait().unwrap().is_none();
        let _ = std::fs::remove_file(identity_file(&other_file));
        let _ = std::fs::remove_file(&other_file);
        assert!(still_running, "the reaper killed pid {} although its identity is not the recorded one", other.0.id());
    }

    #[test]
    fn a_red_hung_route_row_leaves_its_child_killed() {
        let pidfile = own_pidfile!();
        let _ = std::fs::remove_file(&pidfile);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "capture::tests::hang_child"])
            .arg(format!("pidfile={}", pidfile.display()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let recorded = poll_within(BACKSTOP, || std::fs::read_to_string(&pidfile).ok().and_then(|t| t.trim().parse::<u32>().ok()));
        let reap = ReapRecordedChild(pidfile);
        let Some(pid) = recorded else {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the child never recorded its pid");
        };
        assert_eq!(pid, child.id(), "the recorded pid is the child's");
        // The waiter reaps the child when it exits; process_is_gone alone counts an unreaped zombie as alive.
        let (exited, ended) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = exited.send(child.wait());
        });
        drop(reap);
        let ended = ended.recv_timeout(BACKSTOP);
        // Whatever the guard did, this test ends its own child, so the waiter returns.
        if ended.is_err() {
            kill_pid(pid);
        }
        assert!(matches!(&ended, Ok(Ok(status)) if !status.success()), "the guard left pid {pid} of the hung child running");
    }

    /// Whether no process, not even an unreaped zombie, answers to `pid`.
    fn process_is_gone(pid: u32) -> bool {
        #[cfg(unix)]
        {
            // SAFETY: signal 0 only checks that the pid exists.
            let sent = unsafe { libc::kill(pid as libc::pid_t, 0) };
            sent == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER};
            use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
            const STILL_ACTIVE: u32 = 259;
            // SAFETY: a query-only handle to a pid, closed below; the exit code is one u32 of ours.
            unsafe {
                let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if handle.is_null() {
                    return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32);
                }
                let mut code = 0u32;
                let known = GetExitCodeProcess(handle, &mut code) != 0;
                CloseHandle(handle);
                known && code != STILL_ACTIVE
            }
        }
    }

    #[test]
    fn a_hung_route_is_killed_when_exec_times_out() {
        let pidfile = own_pidfile!();
        // Ends the hung child by its recorded pid however this test ends, so a red row leaves nothing running.
        let _reap = ReapRecordedChild(pidfile.clone());
        let me = std::env::current_exe().unwrap().into_os_string();
        let argv = vec![me, "--ignored".into(), "--exact".into(), "capture::tests::hang_child".into(), format!("pidfile={}", pidfile.display()).into()];
        // A run that overran its limit before the child wrote its pid recorded none: it says nothing about the kill, so another run follows.
        let pid = poll_within(BACKSTOP, || {
            let _ = std::fs::remove_file(&pidfile);
            let (done, ended) = mpsc::channel();
            let route = argv.clone();
            // owner: this test; exec ends the child at its limit, and the thread ends with exec
            std::thread::spawn(move || {
                let _ = done.send(exec(&lanes_for("hung-route"), &route, Stdin::Null, "t", Duration::from_millis(2500), "grok", "pre_tool_use"));
            });
            let ended = ended.recv_timeout(BACKSTOP).expect("exec did not return");
            assert!(matches!(ended, Err(Failure::Timeout(_))), "the hung route must time out");
            std::fs::read_to_string(&pidfile).ok().and_then(|t| t.trim().parse::<u32>().ok())
        });
        let pid = pid.expect("no run of the hung route recorded its pid before it was killed");
        // The kill was issued before exec returned; the wait here is on the process ending, not on the production reap bound.
        assert!(poll_within(BACKSTOP, || process_is_gone(pid).then_some(())).is_some(), "pid {pid} of the hung route was still alive after exec returned");
    }

    /// HAND-DERIVED: dropping a running route child ends it, so no exit that skips settling leaves it behind.
    #[test]
    fn dropping_an_unsettled_route_child_ends_it() {
        let pidfile = own_pidfile!();
        let _ = std::fs::remove_file(&pidfile);
        // Ends the hung child by its recorded pid however this test ends, so a red row leaves nothing running.
        let _reap = ReapRecordedChild(pidfile.clone());
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--ignored", "--exact", "capture::tests::hang_child"]).arg(format!("pidfile={}", pidfile.display()));
        command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        let spawning = SPAWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut child = command.spawn().expect("start the hanging child");
        drop(spawning);
        // The child's stdout reaches end of file only when the child exits, so that end is the event waited on.
        let stdout = child.stdout.take().expect("the child's stdout");
        let (exited, ended) = mpsc::channel();
        std::thread::spawn(move || {
            let mut stdout = stdout;
            let _ = exited.send(std::io::copy(&mut stdout, &mut std::io::sink()));
        });
        drop(RouteChild::adopt(child));
        assert!(ended.recv_timeout(BACKSTOP).is_ok(), "dropping an unsettled route child left the child running");
    }

    /// Waits for a stdin line, starts a hanging group member (`childfile=<path>` gets its pid), then exits.
    #[test]
    #[ignore = "only runs as the route of the leader-exit test below"]
    fn leader_starts_a_member_and_exits() {
        let Some(childfile) = std::env::args().find_map(|a| a.strip_prefix("childfile=").map(String::from)) else { return };
        let mut line = String::new();
        let _ = std::io::stdin().read_line(&mut line);
        // As Node does at startup, so the member does not hold the route's stdout pipe open past its exit.
        let spawning = SPAWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        crate::sys::stop_handle_inheritance();
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--ignored", "--exact", "capture::tests::hang_child"]).arg(format!("pidfile={childfile}"));
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        drop(cmd.spawn());
        drop(spawning);
    }

    /// Blocks until the child `pid` has exited, leaving it unreaped so its pid still names its group.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn wait_for_leader_exit(pid: u32) {
        // SAFETY: `info` is a zeroed siginfo_t that waitid fills in; WNOWAIT leaves the child unreaped, so the pid is still its own.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOWAIT) };
        assert_eq!(rc, 0, "waitid could not wait for the route's leader {pid}");
    }

    /// Other platforms have no WNOWAIT wait here, so the row drops the route once its stdout has closed.
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn wait_for_leader_exit(_pid: u32) {}

    /// HAND-DERIVED: dropping an unsettled route whose leader exited still ends the member it started.
    #[test]
    fn dropping_a_route_whose_leader_exited_ends_its_member() {
        let pidfile = own_pidfile!();
        let _ = std::fs::remove_file(&pidfile);
        // Ends the recorded member however this test ends, so a red row leaves nothing running.
        let _reap = ReapRecordedChild(pidfile.clone());
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--ignored", "--exact", "capture::tests::leader_starts_a_member_and_exits"]).arg(format!("childfile={}", pidfile.display()));
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        crate::sys::guard_child(&mut command);
        let spawning = SPAWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let child = command.spawn().expect("start the route");
        drop(spawning);
        // The route is in its group before it is released to start its member.
        let mut route = RouteChild::adopt(child);
        let mut stdin = route.child.stdin.take().expect("the route's stdin");
        let stdout = route.child.stdout.take().expect("the route's stdout");
        let (exited, ended) = mpsc::channel();
        std::thread::spawn(move || {
            let mut stdout = stdout;
            let _ = exited.send(std::io::copy(&mut stdout, &mut std::io::sink()));
        });
        stdin.write_all(b"go\n").expect("release the route");
        drop(stdin);
        assert!(ended.recv_timeout(BACKSTOP).is_ok(), "the route did not end on its own");
        let read = || std::fs::read_to_string(&pidfile).ok().and_then(|t| t.trim().parse::<u32>().ok());
        let pid = poll_within(BACKSTOP, read).expect("the route's member never recorded its pid");
        // The route's stdout closed as it exited, and nothing has reaped it yet.
        wait_for_leader_exit(route.child.id());
        drop(route);
        let gone = poll_within(BACKSTOP, || process_is_gone(pid).then_some(())).is_some();
        assert!(gone, "dropping a route whose leader had exited left its member {pid} running");
    }

    /// Hanging route that starts a hanging child of its own: `parentfile=<path>` gets its pid, `childfile=<path>` the child's.
    #[test]
    #[ignore = "only runs as the route of the grandchild kill test below"]
    fn hang_parent() {
        let arg = |key: &str| std::env::args().find_map(|a| a.strip_prefix(key).map(String::from));
        let (Some(parentfile), Some(childfile)) = (arg("parentfile="), arg("childfile=")) else { return };
        record_identity(std::path::Path::new(&parentfile), std::process::id());
        std::fs::write(parentfile, std::process::id().to_string()).unwrap();
        let grandchild = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "capture::tests::hang_child"])
            .arg(format!("pidfile={childfile}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        drop(grandchild);
        std::thread::sleep(Duration::from_secs(120));
    }

    /// Route that starts a detached hanging child (`childfile=<path>` gets its pid), waits for the pid, answers `{}`, exits.
    #[test]
    #[ignore = "only runs as the route of the in-time test below"]
    fn exit_parent() {
        let arg = |key: &str| std::env::args().find_map(|a| a.strip_prefix(key).map(String::from));
        let Some(childfile) = arg("childfile=") else { return };
        // As Node does at startup, so the child does not hold this route's stdout pipe open past the route's exit.
        let spawning = SPAWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        crate::sys::stop_handle_inheritance();
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--ignored", "--exact", "capture::tests::hang_child"]).arg(format!("pidfile={childfile}"));
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, as Node's detached spawn.
            cmd.creation_flags(0x8 | 0x200);
        }
        drop(cmd.spawn());
        drop(spawning);
        // Bounded by BACKSTOP; the row asserts on the pid, so a child that never wrote it fails there.
        let _ = poll_within(BACKSTOP, || std::fs::metadata(&childfile).is_ok().then_some(()));
        println!("{{}}");
    }

    #[test]
    fn a_route_that_ends_in_time_leaves_what_it_started_running() {
        let pidfile = own_pidfile!();
        let _ = std::fs::remove_file(&pidfile);
        // Ends the recorded grandchild however this test ends, so a red row leaves nothing running.
        let _reap = ReapRecordedChild(pidfile.clone());
        let me = std::env::current_exe().unwrap().into_os_string();
        let test = "capture::tests::exit_parent".into();
        let file = format!("childfile={}", pidfile.display()).into();
        let argv = vec![me, "--ignored".into(), "--exact".into(), test, file];
        let ended = exec(&lanes_for("route-ends-in-time"), &argv, Stdin::Null, "t", BACKSTOP, "claudecode", "pre_tool_use");
        // The harness header makes the route's stdout "not JSON", a verdict reached only once the route exited by itself.
        match ended {
            Err(Failure::Output(what)) => assert_eq!(what, "not JSON", "the route did not end on its own exit"),
            Err(other) => panic!("the route did not end on its own exit: {other}"),
            Ok(_) => panic!("the harness header cannot be a JSON answer"),
        }
        let read = || std::fs::read_to_string(&pidfile).ok().and_then(|t| t.trim().parse::<u32>().ok());
        let pid = poll_within(BACKSTOP, read).expect("the route's child never recorded its pid");
        assert!(!process_is_gone(pid), "grandchild pid {pid} was ended with a route that finished in time");
    }

    #[test]
    fn the_end_of_a_route_is_handed_its_group_and_not_only_its_child() {
        let me = std::env::current_exe().unwrap();
        let mut child = Command::new(me).args(["--list"]).stdout(Stdio::null()).spawn().unwrap();
        let group = crate::sys::adopt_child(&child);
        let mut handed = None;
        reap_route_by(&mut child, &group, |g| handed = Some(g.clone()));
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(handed, Some(group.clone()), "the route's end must be handed its group");
        assert_eq!(group.leader, child.id(), "the group must be the one the route heads");
    }

    #[test]
    fn a_timed_out_route_takes_the_child_it_started_with_it() {
        let pidfile = own_pidfile!();
        let parentfile = pidfile.with_extension("parent");
        // Each recorded pid is ended however this test ends, so a red row leaves nothing running.
        let _reap_child = ReapRecordedChild(pidfile.clone());
        let _reap_parent = ReapRecordedChild(parentfile.clone());
        let me = std::env::current_exe().unwrap().into_os_string();
        let argv = vec![
            me,
            "--ignored".into(),
            "--exact".into(),
            "capture::tests::hang_parent".into(),
            format!("parentfile={}", parentfile.display()).into(),
            format!("childfile={}", pidfile.display()).into(),
        ];
        // A run that overran its limit before the grandchild wrote its pid says nothing about the kill, so another run follows.
        let pid = poll_within(BACKSTOP, || {
            let _ = std::fs::remove_file(&pidfile);
            let (done, ended) = mpsc::channel();
            let route = argv.clone();
            // owner: this test; exec ends the route at its limit, and the thread ends with exec
            std::thread::spawn(move || {
                let limit = Duration::from_millis(2500);
                let _ = done.send(exec(&lanes_for("timed-out-route"), &route, Stdin::Null, "t", limit, "grok", "pre_tool_use"));
            });
            let ended = ended.recv_timeout(BACKSTOP).expect("exec did not return");
            assert!(matches!(ended, Err(Failure::Timeout(_))), "the hung route must time out");
            std::fs::read_to_string(&pidfile).ok().and_then(|t| t.trim().parse::<u32>().ok())
        });
        let pid = pid.expect("no run of the route recorded its grandchild's pid before it was killed");
        let gone = poll_within(BACKSTOP, || process_is_gone(pid).then_some(())).is_some();
        assert!(gone, "grandchild pid {pid} outlived its route");
    }

    #[test]
    fn a_poll_whose_bound_has_passed_gives_up_instead_of_probing_on() {
        let mut calls = 0;
        let found = poll_within(Duration::ZERO, || {
            calls += 1;
            (calls > 1).then_some(())
        });
        assert!(found.is_none(), "a zero bound allows the first probe only");
    }

    #[test]
    fn a_poll_that_never_answers_returns_none_at_its_bound() {
        assert!(poll_within(Duration::from_millis(1), || None::<()>).is_none(), "a poll that never answers returns None");
    }

    #[test]
    fn the_reap_a_route_gets_is_bounded_by_the_reap_bound() {
        let mut child = Command::new(std::env::current_exe().unwrap()).args(["--list"]).stdout(Stdio::null()).spawn().unwrap();
        let mut bound = None;
        reap_by(&mut child, |_, given| bound = Some(given));
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(bound, Some(REAP_BOUND), "the reap must be handed REAP_BOUND");
    }

    #[test]
    fn the_production_reap_leaves_the_child_gone_once_its_pidfile_shows_it_started() {
        let pidfile = own_pidfile!();
        let _ = std::fs::remove_file(&pidfile);
        let me = std::env::current_exe().unwrap();
        let mut child = Command::new(me).args(["--ignored", "--exact", "capture::tests::hang_child"]).arg(format!("pidfile={}", pidfile.display())).stdout(Stdio::null()).spawn().unwrap();
        let started = poll_within(BACKSTOP, || pidfile.exists().then_some(()));
        let pid = child.id();
        if started.is_none() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(&pidfile);
        assert!(started.is_some(), "the hang child never wrote its pidfile");
        reap(&mut child);
        let gone = poll_within(BACKSTOP, || process_is_gone(pid).then_some(())).is_some();
        let _ = child.kill();
        let _ = child.wait();
        assert!(gone, "kill_and_reap returned with pid {pid} still alive");
    }

    /// FORMAT-DERIVED: Claude Code reads a PreCompact hook's raw stdout as the summarizer's instructions (src/hook_selftest.ts validAnswer), and install.ts spells the event `pre_compact`.
    #[test]
    fn claude_codes_compaction_event_passes_plain_text_on_exit_0_and_nothing_else_does() {
        let manifest = b"When summarizing this session, keep the file paths below exactly as written.";
        for event in ["pre_compact", "PreCompact"] {
            assert_eq!(judge_for("claudecode", event, Some(0), manifest, b"").unwrap(), 0, "{event}: the manifest text must pass on exit 0");
            assert!(matches!(judge_for("claudecode", event, Some(2), manifest, b""), Err(Failure::Output("not JSON"))), "{event}: plain text must not pass on exit 2");
            assert!(matches!(judge_for("claudecode", event, Some(1), manifest, b""), Err(Failure::Exit(1))), "{event}: plain text must not pass on exit 1");
        }
        for (harness, event) in
            [("claudecode", "pre_tool_use"), ("claudecode", "session_start"), ("codex", "pre_compact"), ("copilot_cli", "preCompact"), ("kimi", "pre_compact"), ("grok", "pre_compact")]
        {
            assert!(matches!(judge_for(harness, event, Some(0), manifest, b""), Err(Failure::Output("not JSON"))), "{harness} {event}: plain text must keep failing the JSON rule");
        }
        assert_eq!(judge_for("claudecode", "pre_compact", Some(0), b"{}", b"").unwrap(), 0, "a JSON answer still passes");
        assert!(matches!(judge_for("claudecode", "pre_compact", Some(0), b"", b""), Err(Failure::Output("empty"))), "an empty answer still fails where the safe answer is not empty");
    }

    #[test]
    fn a_block_that_speaks_on_stderr_alone_is_an_answer_but_only_from_exit_2() {
        assert_eq!(judge(Some(2), b"", b"blocked: use the other command", true).unwrap(), 2);
        assert!(matches!(judge(Some(2), b"", b"  \n", true), Err(Failure::Output("empty"))));
        assert!(matches!(judge(Some(1), b"", b"loader noise", true), Err(Failure::Exit(1))));
        assert!(matches!(judge(Some(13), b"{}", b"loader noise", true), Err(Failure::Exit(13))));
    }
}
