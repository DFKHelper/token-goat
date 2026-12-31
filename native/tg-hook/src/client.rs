//! The relay: `callServer` and `relayViaServer` from src/hook_client.ts, speaking the harness-aware protocol (`HARNESS_PROTOCOL_VERSION`, src/hook_server.ts `serveConnection`) so this client carries no harness logic. Every outcome maps to one of two endings: the server answered (its bytes are printed and its exit code returned), or nothing was dispatched and the caller runs the wrapped Node command. A request lost after it was handed over prints the harness's no-op instead, because running a hook twice is worse than failing it open.

use crate::out::emit;
use std::cell::{Cell, OnceCell};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::conn::{Conn, ConnectError, FrameConn, FrameError};
use crate::jsstr::{js_trim, os_to_js};
use crate::paths;
use crate::protocol::{self, HARNESS_PROTOCOL_VERSION, SERVER_SLOTS};

/// `HANDSHAKE_TIMEOUT_MS`: how long one server gets to answer the hello. One that cannot is busy in synchronous work for another caller.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(150);
/// `FIND_BUDGET_MS`: no slot is tried once this much time has gone on finding one. An attempt already under way is not cut short by it, as in `callServer`.
pub const FIND_BUDGET: Duration = Duration::from_millis(300);
/// `HEDGE_MS`: how long a slot gets to answer the hello on the first look before the next slot is asked. An idle server answers in 1 to 3 ms.
pub const HEDGE: Duration = Duration::from_millis(40);
/// `RESPONSE_TIMEOUT_MS`: a dispatched request not answered by now is failed open.
pub const RESPONSE_TIMEOUT: Duration = Duration::from_millis(120_000);
/// `COPILOT_HOOK_RESPONSE_TIMEOUT_MS`: the Copilot CLI wait for a dispatched request, used when its variable is unset or unusable.
const COPILOT_RESPONSE_TIMEOUT_MS: f64 = 12_000.0;
/// `MAX_COPILOT_HOOK_RESPONSE_TIMEOUT_MS`: the most the variable can raise it to.
const COPILOT_RESPONSE_TIMEOUT_MAX_MS: f64 = 45_000.0;
/// The variable that sets the Copilot CLI wait.
const COPILOT_RESPONSE_TIMEOUT_VAR: &str = "TOKEN_GOAT_COPILOT_HOOK_CLIENT_TIMEOUT_MS";

/// `responseTimeoutFor` for a hook call: Copilot CLI waits 12 s, or the integer in `env`'s variable clamped to 1..=45000 as `envInt` clamps it (a trimmed `^[+-]?\d+$`, anything else the default); every other harness waits [`RESPONSE_TIMEOUT`]. Held to the Node function by response_timeouts.json.
pub fn response_timeout_for(harness: &str, env: &dyn Fn(&str) -> Option<String>) -> Duration {
    if harness != "copilot_cli" {
        return RESPONSE_TIMEOUT;
    }
    let ms = env(COPILOT_RESPONSE_TIMEOUT_VAR).and_then(|raw| {
        let norm = js_trim(&raw);
        let digits = norm.strip_prefix(['+', '-']).unwrap_or(norm);
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        // parseInt reads digits as a double: a value past the double range is Infinity, which envInt refuses.
        norm.parse::<f64>().ok().filter(|v| v.is_finite())
    });
    let ms = ms.map_or(COPILOT_RESPONSE_TIMEOUT_MS, |v| v.clamp(1.0, COPILOT_RESPONSE_TIMEOUT_MAX_MS));
    Duration::from_millis(ms as u64)
}

/// `DISABLED_MARKER_TTL_MS`.
const DISABLED_MARKER_TTL: Duration = Duration::from_millis(10 * 60_000);

/// One hook call, as the command line describes it.
pub struct Call {
    pub harness: String,
    pub event: String,
    pub entry: String,
    pub script_dir: Option<String>,
    pub response_timeout: Duration,
    /// The call's one deadline: no connect, handshake or response wait runs past it.
    pub deadline: Option<Instant>,
}

/// How a call ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Ending {
    /// The server answered: whatever it streamed is on stdout already, and this is the code to exit with.
    Served(i32),
    /// Nothing was dispatched: run the wrapped command. The reason is what the Node side records for the call (see `fallback::REASON_ENV`).
    Fallback(&'static str),
}

/// How one attempt on one slot ended, as `attempt` in src/hook_client.ts classifies it.
enum Outcome {
    Served {
        stdout: String,
        exit: i32,
    },
    /// Dispatched, then no verified answer: `busy` answers through answer_busy; else `noop` is printed.
    Lost {
        noop: String,
        busy: bool,
    },
    Absent,
    Busy,
    Stale,
    /// A connection-level failure: `callServer` tries the next slot.
    Refused,
    /// The server named this harness unknown, or failed to prove it holds the key, or the frame is too long for it: every slot would answer alike.
    NoSlotWill,
}

/// `envBool('TOKEN_GOAT_HOOK_SERVER', true)`: the switch that turns the resident server off for this process.
fn server_enabled() -> bool {
    let Some(raw) = std::env::var_os("TOKEN_GOAT_HOOK_SERVER") else { return true };
    let raw = os_to_js(&raw);
    !matches!(js_trim(&raw).to_lowercase().as_str(), "0" | "false" | "no" | "off")
}

/// Whether a server recently found itself turned off. src/hook_client.ts reads the same marker only to stop starting servers, and only while its content matches the config's modification time; a marker is never removed, so honouring it forever would leave this client falling back long after the server was turned on again. Within its ten minutes the check is looser here (content not compared), which can only mean an unneeded fallback, never a missed one: the Node shim that runs next keeps the exact rule.
fn recently_disabled(data_dir: &str) -> bool {
    let marker = crate::nodepath::join(paths::Platform::HOST.flavor(), &[data_dir, "hook-server.disabled"]);
    let Ok(modified) = std::fs::metadata(marker).and_then(|m| m.modified()) else { return false };
    // A modification time in the future is an age below the limit, as `Date.now() - mtimeMs` makes it.
    std::time::SystemTime::now().duration_since(modified).map_or(true, |age| age < DISABLED_MARKER_TTL)
}

/// `process.cwd()`: libuv drops a trailing backslash unless the directory is a drive root.
pub fn node_cwd() -> Option<String> {
    let dir = os_to_js(std::env::current_dir().ok()?.as_os_str());
    #[cfg(windows)]
    {
        let units: Vec<u16> = dir.encode_utf16().collect();
        if units.len() > 1 && units.last() == Some(&u16::from(b'\\')) && !(units.len() == 3 && units[1] == u16::from(b':')) {
            return Some(dir[..dir.len() - 1].to_string());
        }
    }
    Some(dir)
}

/// `envSnapshot()`: every variable `process.env` enumerates, each with the value `process.env[name]` returns. Node lists the names from the environment block, skipping those that start with `=` (Windows' per-drive directories), and looks each value up again by its decoded name, so a name that does not survive decoding reads as undefined and is left out.
pub fn env_snapshot() -> Map<String, Value> {
    let mut env = Map::new();
    for (name, _) in std::env::vars_os() {
        let name = os_to_js(&name);
        if name.is_empty() || name.starts_with('=') {
            continue;
        }
        if let Some(value) = std::env::var_os(&name) {
            env.insert(name, Value::String(os_to_js(&value)));
        }
    }
    env
}

fn nonce() -> Option<String> {
    let mut bytes = [0u8; 16];
    crate::sys::random_bytes(&mut bytes).then(|| bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The no-op outputs a verified challenge carries, or `None` for a challenge that is not one.
fn challenge_noops(msg: &Map<String, Value>) -> Option<(String, Vec<(String, String)>)> {
    let noop = msg.get("noop")?.as_str()?.to_string();
    let noops = msg
        .get("noops")?
        .as_array()?
        .iter()
        .map(|pair| match pair.as_array().map(Vec::as_slice) {
            Some([Value::String(event), Value::String(out)]) => Some((event.clone(), out.clone())),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    Some((noop, noops))
}

/// Where the send of a request and the wait for its reply end: `timeout` from `now`, and no later than the call's deadline less the reserve an answer needs; a lost reply is answered after this.
fn response_end(now: Instant, timeout: Duration, call_deadline: Option<Instant>) -> Instant {
    // An absurd response timeout (u64::MAX ms) overflows Instant; a day is past every host limit.
    let waited_to = now.checked_add(timeout).unwrap_or_else(|| now + Duration::from_secs(86_400));
    call_deadline.map_or(waited_to, |d| waited_to.min(crate::out::answer_wait_end(d, now)))
}

/// One attempt against `slot`: connect (by `connect_by`), hello, verified challenge, request, then the `out` frames and the `done` frame.
fn attempt(endpoint: &str, key: &[u8], call: &Call, make_body: &dyn Fn() -> String, connect_by: Option<Instant>, limit: Option<Instant>) -> Outcome {
    let started = Instant::now();
    let cap = |t: Instant| call.deadline.map_or(t, |d| t.min(d));
    let handshake_deadline = limit.map_or(cap(started + HANDSHAKE_TIMEOUT), |end| cap(started + HANDSHAKE_TIMEOUT).min(end));
    let conn = match Conn::connect(endpoint, connect_by.unwrap_or(handshake_deadline)) {
        Ok(conn) => conn,
        Err(ConnectError::Absent) => return Outcome::Absent,
        Err(ConnectError::Busy) => return Outcome::Busy,
        Err(ConnectError::Other) => return Outcome::Refused,
    };
    let mut conn = FrameConn::new(conn);
    let Some(nc) = nonce() else { return Outcome::NoSlotWill };
    let hello = protocol::encode_message(&json!({ "t": "hello", "v": HARNESS_PROTOCOL_VERSION, "nc": nc, "h": call.harness }));
    if conn.send(&hello, handshake_deadline).is_err() {
        return Outcome::Refused;
    }
    let challenge = match conn.next(handshake_deadline) {
        Ok(msg) => msg,
        Err(FrameError::Timeout) => return Outcome::Busy,
        Err(_) => return Outcome::Refused,
    };
    match challenge.get("t").and_then(Value::as_str) {
        Some("busy") => return Outcome::Busy,
        Some("stale") => return Outcome::Stale,
        Some("refused") => return Outcome::NoSlotWill,
        Some("challenge") => {}
        _ => return Outcome::Refused,
    }
    // The server proves it holds the key, and vouches for the harness and the no-op outputs, before anything about the request leaves this process.
    let ns = challenge.get("ns").and_then(Value::as_str).unwrap_or("");
    let Some((noop, noops)) = challenge_noops(&challenge) else { return Outcome::NoSlotWill };
    let v2 = challenge.get("v").and_then(Value::as_u64) == Some(u64::from(HARNESS_PROTOCOL_VERSION));
    let their_mac = challenge.get("mac").and_then(Value::as_str).unwrap_or("");
    if ns.is_empty() || !v2 || !protocol::mac_matches(&protocol::challenge_mac_v2(key, &nc, ns, &call.harness, &noop, &noops), their_mac) {
        return Outcome::NoSlotWill;
    }
    let reply = noops.iter().find(|(event, _)| *event == call.event).map_or(noop.clone(), |(_, out)| out.clone());
    // The body is built here, once the slot has answered and just before it is signed and sent, so `elapsedMs` counts the wait on every slot asked before this one.
    let body = make_body();
    let request = protocol::encode_message(&json!({ "t": "req", "mac": protocol::request_mac_v2(key, &nc, ns, &call.harness, &body), "body": body }));
    // The server hangs up on a frame this long before reading any of it.
    if !protocol::frame_fits(&request) {
        return Outcome::NoSlotWill;
    }
    let response_deadline = response_end(Instant::now(), call.response_timeout, call.deadline);
    // A request not written whole never reached the server's handler, which reads the complete frame before it acts, so running it here instead cannot run it twice.
    if conn.send(&request, response_deadline).is_err() {
        return Outcome::Refused;
    }
    // Only a request that went out can be lost, so the answer for a lost one is prepared here, with the one parse of its input.
    let lost = lost_outcome(call, &body, reply);
    let mut seq: u64 = 0;
    loop {
        let Ok(msg) = conn.next(response_deadline) else { return lost };
        match msg.get("t").and_then(Value::as_str) {
            // Another caller was dispatched between this one's challenge and its request, or the server began retiring: this request was not run.
            Some("busy") if seq == 0 => return Outcome::Busy,
            Some("stale") if seq == 0 => return Outcome::Stale,
            Some("out") => {
                let data = msg.get("data").and_then(Value::as_str);
                let mac = msg.get("mac").and_then(Value::as_str).unwrap_or("");
                let in_order = msg.get("seq").and_then(Value::as_u64) == Some(seq);
                match data {
                    Some(data) if in_order && protocol::mac_matches(&protocol::out_frame_mac(key, &nc, ns, seq, data), mac) => emit(data),
                    _ => return lost,
                }
                seq += 1;
            }
            Some("done") => {
                let stdout = msg.get("stdout").and_then(Value::as_str);
                let exit = msg.get("exit").and_then(Value::as_i64).and_then(|e| i32::try_from(e).ok());
                let counted = msg.get("n").and_then(Value::as_u64) == Some(seq);
                let mac = msg.get("mac").and_then(Value::as_str).unwrap_or("");
                return match (stdout, exit) {
                    (Some(stdout), Some(exit)) if counted && protocol::mac_matches(&protocol::done_frame_mac(key, &nc, ns, stdout, exit, seq), mac) => {
                        Outcome::Served { stdout: stdout.to_string(), exit }
                    }
                    _ => lost,
                };
            }
            _ => return lost,
        }
    }
}

#[cfg(test)]
thread_local! {
    /// Counts the request-body parses `lost_is_busy` makes, so a test can pin how many a lost outcome costs.
    static PARSES: Cell<u32> = const { Cell::new(0) };
}

/// Whether `lost_answer` names the busy answer for a lost request's stdin.
fn lost_is_busy(call: &Call, body: &str) -> bool {
    #[cfg(test)]
    PARSES.with(|p| p.set(p.get() + 1));
    let request: Option<Value> = serde_json::from_str(body).ok();
    let payload = request.as_ref().and_then(|value| value.get("input")).and_then(Value::as_str).map(str::as_bytes);
    crate::deadline::lost_answer(&call.harness, &call.event, payload) == crate::deadline::Deadline::Busy
}

/// What a lost request answers: the busy answer for its harness `lost_is_busy` names, else the no-op; the input is parsed once.
fn lost_outcome(call: &Call, body: &str, noop: String) -> Outcome {
    let busy = lost_is_busy(call, body);
    Outcome::Lost { noop: if busy { crate::deadline::busy_answer(&call.harness).to_owned() } else { noop }, busy }
}

/// The answer text of `lost_outcome`.
#[cfg(test)]
fn lost_reply(call: &Call, body: &str, noop: String) -> String {
    match lost_outcome(call, body, noop) {
        Outcome::Lost { noop, .. } => noop,
        _ => unreachable!("lost_outcome always returns Lost"),
    }
}

/// The request body with `elapsedMs` set to `elapsed_ms`, the one field that changes between builds.
fn request_body(base: &Value, elapsed_ms: f64) -> String {
    let mut request = base.clone();
    request["elapsedMs"] = json!(elapsed_ms);
    request.to_string()
}

/// The text `record_busy_notice` records; the lane path's own note lives in fallback.rs.
const LOST_BUSY_NOTICE: &str = "the hook could not finish its check in time, so the call was refused; run it again";

/// The busy notice a lost busy answer records under BUSY_ROUTE.
fn record_busy_notice() {
    crate::notice::record_current(crate::notice::BUSY_ROUTE, "", LOST_BUSY_NOTICE);
}

/// `relayViaServer` for `call` with `input`, the whole of stdin. Prints what the server answers; `Fallback` means nothing was printed and nothing dispatched.
pub fn relay(call: Call, input: &str, main_start: Instant) -> (Ending, Option<Prepared>) {
    if !server_enabled() {
        return (Ending::Fallback("server-off"), None);
    }
    let Some(data_dir) = paths::data_dir() else { return (Ending::Fallback("no-data-dir"), None) };
    if recently_disabled(&data_dir) {
        return (Ending::Fallback("server-disabled"), None);
    }
    let Some(key) = paths::read_server_key(&data_dir) else { return (Ending::Fallback("no-key"), None) };
    let Some(cwd) = node_cwd() else { return (Ending::Fallback("no-cwd"), None) };
    let bundle_dir = paths::bundle_dir_for_entry(&call.entry);
    let mut request = json!({
        "kind": "hook",
        "harness": call.harness,
        "event": call.event,
        "input": input,
        "env": env_snapshot(),
        "cwd": cwd,
    });
    if let Some(dir) = &call.script_dir {
        request["scriptDir"] = Value::String(dir.clone());
    }
    let slots = Slots::new(SERVER_SLOTS, Box::new(move |slot| paths::endpoint_for(slot, &data_dir, &bundle_dir)));
    let pipe = Prepared { call, slots, key: key.to_vec(), request, main_start, retry: Cell::new(Retry::default()) };
    let ending = pipe.first_pass();
    match ending {
        Ending::Served(_) => (ending, None),
        Ending::Fallback(_) => (ending, Some(pipe)),
    }
}

/// The request `relay` built, kept so a call waiting for a lane can retry the resident server with the same body.
pub struct Prepared {
    call: Call,
    slots: Slots,
    key: Vec<u8>,
    request: Value,
    main_start: Instant,
    retry: Cell<Retry>,
}

impl Prepared {
    /// The body of one send, stamped with the time this call has run as of now.
    fn body(&self) -> String {
        request_body(&self.request, crate::sys::process_elapsed_ms(self.main_start))
    }

    /// The first pass over every slot, before any lane is waited for; its answers and fallbacks are the ones `relay` always gave.
    fn first_pass(&self) -> Ending {
        let find_end = Instant::now() + FIND_BUDGET;
        let deadline = self.call.deadline.map_or(find_end, |d| find_end.min(d));
        first_pass_over(&self.slots, deadline, self.call.deadline, |endpoint, pass| {
            let limit = match pass {
                Pass::Hedge => Some(Instant::now() + HEDGE),
                Pass::Full => None,
            };
            attempt(endpoint, &self.key, &self.call, &|| self.body(), None, limit)
        })
    }

    /// One lane poll of a waiting call: a server answer ends the wait, otherwise `pause` is spent on this poll.
    pub fn poll(&self, pause: Duration, end: Instant) -> Option<i32> {
        let mut retry = self.retry.get();
        let answer = lane_poll(
            &mut retry,
            &self.slots,
            pause,
            self.call.deadline,
            |endpoint, connect_by| attempt(endpoint, &self.key, &self.call, &|| self.body(), Some(connect_by), Some(end)),
            answer_lost_busy,
        );
        self.retry.set(retry);
        answer
    }
}

/// Each slot's endpoint, computed when the slot is first tried and reused by every later try of the call.
struct Slots {
    endpoints: Vec<OnceCell<String>>,
    compute: Box<dyn Fn(u32) -> String>,
}

impl Slots {
    fn new(count: u32, compute: Box<dyn Fn(u32) -> String>) -> Slots {
        let endpoints = (0..count).map(|_| OnceCell::new()).collect();
        Slots { endpoints, compute }
    }

    fn len(&self) -> usize {
        self.endpoints.len()
    }

    fn endpoint(&self, slot: usize) -> &str {
        self.endpoints[slot].get_or_init(|| (self.compute)(slot as u32))
    }
}

/// How long a slot is asked in one pass of the search.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pass {
    /// The short first look at a slot: at most `HEDGE` for its handshake, so a held slot does not use up the search before a free one is asked.
    Hedge,
    /// The whole handshake allowance, for what is left of the budget.
    Full,
}

/// The deadline the busy note's record waits for: the call's own, since the find budget has often passed by the time a lost request is known and a record waited for until then is cut off.
fn busy_record_deadline(call_deadline: Option<Instant>) -> Option<Instant> {
    call_deadline
}

/// The busy answer for a lost guarded call, and its notice recorded against the call's own deadline.
fn answer_lost_busy(call_deadline: Option<Instant>) {
    crate::out::answer_then_record(crate::out::answer_busy, record_busy_notice, busy_record_deadline(call_deadline), crate::out::RecordWait::Grace);
}

/// One pass over the slots in order, stopping at the first answer that ends the call; `step` makes each attempt.
fn first_pass_over(slots: &Slots, deadline: Instant, call_deadline: Option<Instant>, mut step: impl FnMut(&str, Pass) -> Outcome) -> Ending {
    // A request goes out only after a slot's verified challenge and the passes are sequential, so no request reaches two servers: a slot left after its short look never received it.
    for pass in [Pass::Hedge, Pass::Full] {
        for slot in 0..slots.len() {
            if Instant::now() >= deadline {
                return Ending::Fallback("busy");
            }
            match step(slots.endpoint(slot), pass) {
                Outcome::Served { stdout, exit } => {
                    emit(&stdout);
                    return Ending::Served(exit);
                }
                // What relayViaServer answers for a request a server took and never answered, in this harness's form.
                Outcome::Lost { noop, busy } => {
                    if busy {
                        answer_lost_busy(call_deadline);
                    } else {
                        emit(&noop);
                    }
                    return Ending::Served(0);
                }
                // No server on this slot: the Node command starts one in the background, so the next call is served.
                Outcome::Absent => return Ending::Fallback("absent"),
                Outcome::Stale => return Ending::Fallback("stale"),
                Outcome::NoSlotWill => return Ending::Fallback("refused"),
                Outcome::Busy | Outcome::Refused => {}
            }
        }
    }
    Ending::Fallback("busy")
}

/// Lane polls between resident-server tries while no endpoint exists: a count of polls, not a duration.
const PIPE_POLL_EVERY: u32 = 8;

/// A waiting call's pipe-try state: polls so far, a pending early try, and whether a busy run spent it.
#[derive(Clone, Copy, Default)]
struct Retry {
    polls: u32,
    again: bool,
    early_spent: bool,
}

/// One lane poll: on a try poll each endpoint is connected to, bounded by `pause`, in place of the sleep; otherwise the poll sleeps.
fn lane_poll(
    retry: &mut Retry,
    slots: &Slots,
    pause: Duration,
    call_deadline: Option<Instant>,
    mut step: impl FnMut(&str, Instant) -> Outcome,
    mut on_busy_lost: impl FnMut(Option<Instant>),
) -> Option<i32> {
    retry.polls += 1;
    let early = std::mem::take(&mut retry.again);
    if !early && !retry.polls.is_multiple_of(PIPE_POLL_EVERY) {
        std::thread::sleep(pause);
        return None;
    }
    let started = Instant::now();
    let mut busy = false;
    let mut answer = None;
    for slot in 0..slots.len() {
        match step(slots.endpoint(slot), Instant::now() + pause) {
            Outcome::Served { stdout, exit } => {
                emit(&stdout);
                answer = Some(exit);
                break;
            }
            Outcome::Lost { noop, busy } => {
                if busy {
                    on_busy_lost(call_deadline);
                } else {
                    emit(&noop);
                }
                answer = Some(0);
                break;
            }
            Outcome::Busy => busy = true,
            Outcome::Absent | Outcome::Stale | Outcome::Refused | Outcome::NoSlotWill => {}
        }
    }
    // A busy run earns one early try; a busy answer after that try keeps the poll count.
    if busy {
        if !retry.early_spent {
            retry.again = true;
            retry.early_spent = true;
        }
    } else {
        retry.early_spent = false;
    }
    if answer.is_none() {
        std::thread::sleep(pause.saturating_sub(started.elapsed()));
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    #[test]
    fn the_reply_wait_ends_a_reserve_before_the_call_deadline_so_a_lost_answer_has_time_to_be_written() {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(8);
        let end = response_end(now, Duration::from_secs(60), Some(deadline));
        assert_eq!(end, crate::out::answer_wait_end(deadline, now), "a response timeout past the deadline must end where the answer reserve starts");
        assert!(deadline - end >= crate::out::ANSWER_RESERVE, "the write of a lost answer must keep the whole reserve");
        let sooner = response_end(now, Duration::from_secs(2), Some(deadline));
        assert_eq!(sooner, now + Duration::from_secs(2), "a response timeout inside the reserve edge must still rule");
        assert_eq!(response_end(now, Duration::from_secs(2), None), now + Duration::from_secs(2), "a call with no deadline keeps its response timeout");
        assert!(response_end(now, Duration::from_millis(u64::MAX), None) > now, "an absurd response timeout must not overflow");
        let spent = response_end(now, Duration::from_secs(60), Some(now));
        assert_eq!(spent, now, "a spent deadline leaves no wait, so the request is not sent and the fallback route runs it");
    }

    /// A find deadline a slow machine cannot reach during these tests; the production FIND_BUDGET stays as it is.
    const ROOMY_FIND_BUDGET: Duration = Duration::from_secs(600);

    fn endpoints() -> Slots {
        Slots::new(1, Box::new(|_| "pipe-0".to_string()))
    }

    /// HAND-DERIVED: an endpoint that is absent is tried on poll 8 and on no poll before it.
    #[test]
    fn an_absent_endpoint_is_tried_on_poll_eight_and_not_before() {
        let mut retry = Retry::default();
        let calls = Cell::new(0u32);
        let mut tried_on = Vec::new();
        for poll in 1..=8u32 {
            let before = calls.get();
            lane_poll(
                &mut retry,
                &endpoints(),
                Duration::ZERO,
                None,
                |_, _| {
                    calls.set(calls.get() + 1);
                    Outcome::Absent
                },
                |_| {},
            );
            if calls.get() > before {
                tried_on.push(poll);
            }
        }
        assert_eq!(tried_on, vec![8], "an absent endpoint was tried on polls {tried_on:?}, not on poll 8 alone");
    }

    /// HAND-DERIVED: a busy answer earns one early try; a second busy returns to the poll count (8, 9, 16).
    #[test]
    fn a_busy_endpoint_is_tried_again_on_the_next_poll() {
        let mut retry = Retry::default();
        let calls = Cell::new(0u32);
        let mut tried_on = Vec::new();
        for poll in 1..=16u32 {
            let before = calls.get();
            lane_poll(
                &mut retry,
                &endpoints(),
                Duration::ZERO,
                None,
                |_, _| {
                    calls.set(calls.get() + 1);
                    if calls.get() <= 2 { Outcome::Busy } else { Outcome::Absent }
                },
                |_| {},
            );
            if calls.get() > before {
                tried_on.push(poll);
            }
        }
        assert_eq!(tried_on, vec![8, 9, 16], "a busy endpoint was tried on polls {tried_on:?}, not on 8, 9 and 16");
    }

    /// HAND-DERIVED: busy on all 64 polls: tries 8 and 9, then every 8th poll 16..64, so 9 tries.
    #[test]
    fn a_busy_endpoint_is_tried_once_per_eight_polls_after_its_early_try() {
        let mut retry = Retry::default();
        let calls = Cell::new(0u32);
        let mut tries = 0u32;
        for _ in 1..=64u32 {
            let before = calls.get();
            lane_poll(
                &mut retry,
                &endpoints(),
                Duration::ZERO,
                None,
                |_, _| {
                    calls.set(calls.get() + 1);
                    Outcome::Busy
                },
                |_| {},
            );
            if calls.get() > before {
                tries += 1;
            }
        }
        assert_eq!(tries, 9, "a busy endpoint was tried on {tries} of 64 polls, not on 9 (polls 8, 9, then every 8th)");
    }

    /// Slots whose endpoints are counted as they are computed, so a test sees when each one is computed.
    fn counted_slots() -> (Slots, Rc<Cell<u32>>) {
        let computed = Rc::new(Cell::new(0u32));
        let counter = Rc::clone(&computed);
        let slots = Slots::new(
            SERVER_SLOTS,
            Box::new(move |slot| {
                counter.set(counter.get() + 1);
                format!("pipe-{slot}")
            }),
        );
        (slots, computed)
    }

    /// HAND-DERIVED: a busy note is recorded against the call's own deadline even when the find budget has passed, and a call with no deadline keeps the smallest hook limit.
    #[test]
    fn a_busy_note_is_recorded_against_the_calls_deadline_not_the_finds() {
        let now = Instant::now();
        let call_end = now + Duration::from_secs(3);
        assert_eq!(busy_record_deadline(Some(call_end)), Some(call_end), "the record must wait to the call's deadline, not the passed find deadline");
        assert_eq!(busy_record_deadline(None), None, "a call with no deadline must leave the record on the smallest hook limit");
    }

    /// HAND-DERIVED: a busy lost-reply note from a lane poll is recorded against the call's own deadline, not the poll's pause.
    #[test]
    fn a_lane_polls_lost_busy_note_is_recorded_against_the_calls_deadline() {
        let call_end = Instant::now() + Duration::from_secs(30);
        let seen: Cell<Option<Option<Instant>>> = Cell::new(None);
        let mut retry = Retry { again: true, ..Retry::default() };
        let answer = lane_poll(&mut retry, &endpoints(), Duration::ZERO, Some(call_end), |_, _| Outcome::Lost { noop: String::new(), busy: true }, |deadline| seen.set(Some(deadline)));
        assert_eq!(answer, Some(0));
        assert_eq!(seen.get(), Some(Some(call_end)), "the note must wait to the call's deadline, as the first pass does");
        let seen_none: Cell<Option<Option<Instant>>> = Cell::new(None);
        lane_poll(
            &mut Retry { again: true, ..Retry::default() },
            &endpoints(),
            Duration::ZERO,
            None,
            |_, _| Outcome::Lost { noop: String::new(), busy: true },
            |deadline| seen_none.set(Some(deadline)),
        );
        assert_eq!(seen_none.get(), Some(None), "a call with no deadline keeps the smallest hook limit");
    }

    /// HAND-DERIVED: a lost outcome parses the request body once, whatever the answer, and its answers are the ones `lost_reply` gave.
    #[test]
    fn a_lost_outcome_parses_the_body_once() {
        let call = Call { harness: "claudecode".into(), event: "PreToolUse".into(), entry: String::new(), script_dir: None, response_timeout: Duration::from_secs(1), deadline: None };
        let body = serde_json::json!({ "kind": "hook", "input": r#"{"tool_name":"Write","tool_input":{"file_path":"a.txt"}}"# }).to_string();
        PARSES.with(|p| p.set(0));
        let Outcome::Lost { noop, busy } = lost_outcome(&call, &body, "NOOP".into()) else { panic!("not lost") };
        assert_eq!(PARSES.with(Cell::get), 1, "the body was parsed more than once");
        assert!(busy);
        assert_eq!(noop, crate::deadline::BUSY_ANSWER);
    }

    /// HAND-DERIVED: a body is stamped with the clock reading of the moment it is built, so a later build reports a later time.
    #[test]
    fn a_body_carries_the_elapsed_time_given_when_it_is_built() {
        let base = json!({ "kind": "hook", "event": "e" });
        let at = |ms: f64| serde_json::from_str::<Value>(&request_body(&base, ms)).unwrap()["elapsedMs"].as_f64().unwrap();
        assert_eq!(at(3.0), 3.0);
        assert_eq!(at(250.5), 250.5, "a wait of 250.5 ms on held slots is reported, not the earlier reading");
        assert!(base.get("elapsedMs").is_none(), "the base request must not carry a stamp");
    }

    /// HAND-DERIVED: a pass answered by slot 0 computes the endpoint of slot 0 and no other.
    #[test]
    fn a_pass_answered_by_slot_zero_computes_one_endpoint() {
        let (slots, computed) = counted_slots();
        let ending = first_pass_over(&slots, Instant::now() + ROOMY_FIND_BUDGET, None, |_, _| Outcome::Stale);
        assert!(matches!(ending, Ending::Fallback("stale")), "the pass did not end at slot 0");
        assert_eq!(computed.get(), 1, "a pass answered by slot 0 computed {} endpoints, not 1", computed.get());
    }

    /// HAND-DERIVED: a pass that reaches slot 2 computes three endpoints, and a later poll that tries every slot computes none.
    #[test]
    fn a_pass_reaching_slot_two_computes_three_endpoints_and_a_later_poll_none() {
        let (slots, computed) = counted_slots();
        let mut steps = vec![Outcome::Busy, Outcome::Refused, Outcome::Absent].into_iter();
        let ending = first_pass_over(&slots, Instant::now() + ROOMY_FIND_BUDGET, None, |_, _| steps.next().expect("one step per slot"));
        assert!(matches!(ending, Ending::Fallback("absent")), "the pass did not end at slot 2");
        assert_eq!(computed.get(), 3, "a pass reaching slot 2 computed {} endpoints, not 3", computed.get());
        let mut retry = Retry::default();
        for _ in 0..PIPE_POLL_EVERY {
            lane_poll(&mut retry, &slots, Duration::ZERO, None, |_, _| Outcome::Absent, |_| {});
        }
        assert_eq!(computed.get(), 3, "a later poll computed endpoints again: {} in all, not 3", computed.get());
    }

    /// Runs a pass whose step answers by `(slot, pass)` from `rule` and returns the ending with every `(slot, pass)` asked, in order.
    fn run_pass(deadline: Instant, rule: impl Fn(usize, Pass) -> Outcome) -> (Ending, Vec<(usize, Pass)>) {
        let (slots, _) = counted_slots();
        let asked = std::cell::RefCell::new(Vec::new());
        let ending = first_pass_over(&slots, deadline, None, |endpoint, pass| {
            let slot: usize = endpoint.trim_start_matches("pipe-").parse().expect("a counted endpoint");
            asked.borrow_mut().push((slot, pass));
            rule(slot, pass)
        });
        (ending, asked.into_inner())
    }

    fn served() -> Outcome {
        Outcome::Served { stdout: String::new(), exit: 7 }
    }

    /// HAND-DERIVED: slots 0 and 1 held (a handshake that times out is Busy), slot 2 free: slot 2 serves the call, each slot looked at once and briefly.
    #[test]
    fn a_free_third_slot_serves_while_the_first_two_are_held() {
        let (ending, asked) = run_pass(Instant::now() + ROOMY_FIND_BUDGET, |slot, _| if slot == 2 { served() } else { Outcome::Busy });
        assert_eq!(ending, Ending::Served(7));
        assert_eq!(asked, vec![(0, Pass::Hedge), (1, Pass::Hedge), (2, Pass::Hedge)], "every slot is asked briefly before any is waited on in full");
    }

    /// HAND-DERIVED: a free slot 0 serves at once and no other slot is asked.
    #[test]
    fn a_free_first_slot_serves_and_no_other_slot_is_asked() {
        let (ending, asked) = run_pass(Instant::now() + ROOMY_FIND_BUDGET, |_, _| served());
        assert_eq!(ending, Ending::Served(7));
        assert_eq!(asked, vec![(0, Pass::Hedge)]);
    }

    /// HAND-DERIVED: a slot held a little past the short look, with every other slot held, is served in the second pass, which asks the slots again in order.
    #[test]
    fn a_slot_freed_after_the_short_look_is_served_in_the_second_pass() {
        let (ending, asked) = run_pass(Instant::now() + ROOMY_FIND_BUDGET, |slot, pass| if pass == Pass::Full && slot == 0 { served() } else { Outcome::Busy });
        assert_eq!(ending, Ending::Served(7));
        assert_eq!(asked, vec![(0, Pass::Hedge), (1, Pass::Hedge), (2, Pass::Hedge), (0, Pass::Full)]);
    }

    /// HAND-DERIVED: every slot held through both passes falls back as busy, each slot asked once per pass.
    #[test]
    fn every_slot_held_through_both_passes_falls_back_busy() {
        let (ending, asked) = run_pass(Instant::now() + ROOMY_FIND_BUDGET, |_, _| Outcome::Refused);
        assert_eq!(ending, Ending::Fallback("busy"));
        let expected: Vec<_> = [Pass::Hedge, Pass::Full].into_iter().flat_map(|pass| (0..3).map(move |slot| (slot, pass))).collect();
        assert_eq!(asked, expected);
    }

    /// HAND-DERIVED: an absent, stale or refusing slot ends the search in the short pass as it ended it before, and no later slot is asked.
    #[test]
    fn an_absent_stale_or_refusing_slot_ends_the_search_in_the_short_pass() {
        for (name, reason) in [("absent", "absent"), ("stale", "stale"), ("refusing", "refused")] {
            let make = || match name {
                "absent" => Outcome::Absent,
                "stale" => Outcome::Stale,
                _ => Outcome::NoSlotWill,
            };
            let (ending, asked) = run_pass(Instant::now() + ROOMY_FIND_BUDGET, |slot, _| if slot == 1 { make() } else { Outcome::Busy });
            assert_eq!(ending, Ending::Fallback(reason), "{name}");
            assert_eq!(asked, vec![(0, Pass::Hedge), (1, Pass::Hedge)], "{name}: no slot after the one that ended the search");
        }
    }

    /// HAND-DERIVED: a request lost after dispatch ends the call in the short pass, and no other slot is asked.
    #[test]
    fn a_lost_request_ends_the_search_and_no_other_slot_is_asked() {
        let (ending, asked) = run_pass(Instant::now() + ROOMY_FIND_BUDGET, |slot, _| if slot == 1 { Outcome::Lost { noop: String::new(), busy: false } } else { Outcome::Busy });
        assert_eq!(ending, Ending::Served(0));
        assert_eq!(asked, vec![(0, Pass::Hedge), (1, Pass::Hedge)]);
    }

    /// HAND-DERIVED: a budget already spent asks no slot in either pass.
    #[test]
    fn a_spent_budget_asks_no_slot() {
        let (ending, asked) = run_pass(Instant::now() - Duration::from_millis(1), |_, _| Outcome::Busy);
        assert_eq!(ending, Ending::Fallback("busy"));
        assert!(asked.is_empty(), "asked {asked:?}");
    }

    /// HAND-DERIVED: a lost write or shell call gets the busy answer; every other lost call keeps the no-op.
    #[test]
    fn a_lost_guarded_call_gets_the_busy_answer_and_others_keep_the_noop() {
        let call = |harness: &str, event: &str| Call { harness: harness.into(), event: event.into(), entry: String::new(), script_dir: None, response_timeout: Duration::from_secs(1), deadline: None };
        let lost = |harness: &str, payload: &str| {
            let body = serde_json::json!({ "kind": "hook", "input": payload }).to_string();
            lost_reply(&call(harness, "PreToolUse"), &body, "NOOP".into())
        };
        let write = r#"{"tool_name":"Write","tool_input":{"file_path":"a.txt"}}"#;
        let shell = r#"{"tool_name":"Bash","tool_input":{"command":"find / -name x"}}"#;
        let read = r#"{"tool_name":"Read","tool_input":{"file_path":"a.txt"}}"#;
        let copilot = r#"{"toolName":"create","toolArgs":{"path":"a.txt"}}"#;
        let copilot_shell = r#"{"toolName":"powershell","toolArgs":{"command":"find / -name x"}}"#;
        let copilot_read = r#"{"toolName":"view","toolArgs":{"path":"a.txt"}}"#;
        assert_eq!(lost("claudecode", write), crate::deadline::BUSY_ANSWER, "a lost claudecode Write");
        assert_eq!(lost("claudecode", shell), crate::deadline::BUSY_ANSWER, "a lost claudecode Bash find");
        assert_eq!(lost("claudecode", read), "NOOP", "a lost claudecode Read is unguarded");
        // FORMAT-DERIVED from src/bridges/copilot_cli.ts::translate: the deny form Copilot CLI reads for a preToolUse.
        let copilot_busy = r#"{"permissionDecision":"deny","permissionDecisionReason":"token-goat is busy; run this again"}"#;
        assert_eq!(lost("copilot_cli", copilot), copilot_busy, "a lost copilot_cli create");
        assert_eq!(lost("copilot_cli", copilot_shell), copilot_busy, "a lost copilot_cli powershell find");
        assert_eq!(lost("copilot_cli", copilot_read), "NOOP", "a lost copilot_cli view is unguarded");
    }

    /// HAND-DERIVED: an unreadable lost body is busy on Claude Code and Copilot CLI for a deny event only.
    #[test]
    fn a_lost_body_that_cannot_be_read_is_busy_on_a_host_that_can_refuse() {
        let call = |harness: &str, event: &str| Call { harness: harness.into(), event: event.into(), entry: String::new(), script_dir: None, response_timeout: Duration::from_secs(1), deadline: None };
        let wrap = |input: serde_json::Value| serde_json::json!({ "kind": "hook", "input": input }).to_string();
        let no_input = r#"{"kind":"hook"}"#;
        let not_text = wrap(serde_json::json!({"toolName": "create"}));
        let not_json = wrap(serde_json::json!("not json"));
        assert_eq!(lost_reply(&call("claudecode", "PreToolUse"), no_input, "NOOP".into()), crate::deadline::BUSY_ANSWER, "claudecode with no input");
        assert_eq!(lost_reply(&call("claudecode", "PreToolUse"), &not_text, "NOOP".into()), crate::deadline::BUSY_ANSWER, "claudecode with an object as input");
        assert_eq!(lost_reply(&call("claudecode", "PreToolUse"), &not_json, "NOOP".into()), crate::deadline::BUSY_ANSWER, "claudecode with input that is not JSON");
        // FORMAT-DERIVED from src/bridges/copilot_cli.ts::translate: the deny form Copilot CLI reads for a preToolUse.
        let copilot_busy = r#"{"permissionDecision":"deny","permissionDecisionReason":"token-goat is busy; run this again"}"#;
        assert_eq!(lost_reply(&call("copilot_cli", "preToolUse"), no_input, "NOOP".into()), copilot_busy, "copilot_cli with no input");
        assert_eq!(lost_reply(&call("copilot_cli", "preToolUse"), &not_json, "NOOP".into()), copilot_busy, "copilot_cli with input that is not JSON");
        assert_eq!(lost_reply(&call("claudecode", "PreToolUse"), no_input, "NOOP".into()), r#"{"decision":"block","reason":"token-goat is busy; run this again"}"#, "claudecode bytes are unchanged");
        assert_eq!(lost_reply(&call("codex", "PreToolUse"), &not_json, "NOOP".into()), "NOOP", "codex has no verified busy form");
        assert_eq!(lost_reply(&call("claudecode", "PostToolUse"), &not_json, "NOOP".into()), "NOOP", "only a deny event is refused");
    }

    /// HAND-DERIVED: a lost busy claudecode call records the Lost notice.
    #[test]
    fn a_lost_busy_claudecode_call_records_the_lost_notice() {
        let call = Call { harness: "claudecode".into(), event: "PreToolUse".into(), entry: String::new(), script_dir: None, response_timeout: Duration::from_secs(1), deadline: None };
        let payload = r#"{"tool_name":"Write","tool_input":{"file_path":"a.txt"}}"#;
        let body = serde_json::json!({ "kind": "hook", "input": payload }).to_string();
        assert!(lost_is_busy(&call, &body), "a lost claudecode Write takes the busy path");
        assert_eq!(LOST_BUSY_NOTICE, "the hook could not finish its check in time, so the call was refused; run it again", "claudecode");
    }

    /// HAND-DERIVED: a lost busy copilot_cli call records the Lost notice.
    #[test]
    fn a_lost_busy_copilot_cli_call_records_the_lost_notice() {
        let call = Call { harness: "copilot_cli".into(), event: "PreToolUse".into(), entry: String::new(), script_dir: None, response_timeout: Duration::from_secs(1), deadline: None };
        let payload = r#"{"toolName":"create","toolArgs":{"path":"a.txt"}}"#;
        let body = serde_json::json!({ "kind": "hook", "input": payload }).to_string();
        assert!(lost_is_busy(&call, &body), "a lost copilot_cli create takes the busy path");
        assert_eq!(LOST_BUSY_NOTICE, "the hook could not finish its check in time, so the call was refused; run it again", "copilot_cli");
    }
}
