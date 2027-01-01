//! tg-hook: the native hook client. The harness runs it in place of the Node hook command, with that whole command after `--`:
//!
//! `tg-hook --harness <name> --event <event> --entry <dist/token-goat.mjs> [--script-dir <dir>] -- <node> <shim> <event> <entry>`
//!
//! It relays the call to token-goat's resident hook server and prints the answer; whenever nothing could be dispatched it runs the command after `--`, unchanged, with the same stdin. The flags carry what the relay needs explicitly rather than having it parse the wrapped command, whose shape differs by harness (a PowerShell string for Codex on Windows, Copilot CLI's own event names): `--harness` selects the server's adapter, `--event` is the event argument the shim is run with (argv[2] of the wrapped command, in the harness's own spelling), `--entry` is the bundle entry the shim names (argv[3]), which locates the server, and `--script-dir` is the shim's directory, which the Copilot CLI adapter hands to VS Code's duplicate-hook guard.

mod capture;
mod client;
mod conn;
mod deadline;
mod fallback;
mod jsstr;
mod lanes;
mod nodepath;
mod notice;
mod out;
mod paths;
mod pointer;
#[cfg(windows)]
mod proc_query;
mod protocol;
mod selftest;
mod session_begun;
mod startup_entry;
#[cfg(windows)]
mod startup_owner;
#[cfg(windows)]
mod startup_process;
mod sys;

use std::ffi::OsString;
use std::time::{Duration, Instant};

/// `process.platform` for this build.
const NODE_PLATFORM: &str = if cfg!(windows) {
    "win32"
} else if cfg!(target_os = "macos") {
    "darwin"
} else if cfg!(target_os = "linux") {
    "linux"
} else if cfg!(target_os = "freebsd") {
    "freebsd"
} else {
    "unknown"
};

/// `process.arch` for this build.
const NODE_ARCH: &str = if cfg!(target_arch = "x86_64") {
    "x64"
} else if cfg!(target_arch = "aarch64") {
    "arm64"
} else {
    "unknown"
};

const USAGE: &str =
    "usage: tg-hook --harness NAME --event EVENT --entry PATH [--script-dir DIR] -- COMMAND [ARG...]\n       tg-hook --selftest | --selftest-vectors | --selftest-real [NAME...] | --selftest-env";

/// The command line of a hook call: the flags, and the command after `--`.
struct HookArgs {
    call: Option<client::Call>,
    /// `--hook-limit-ms`: replaces the harness's limit for the whole call; a test seam.
    limit: Option<Duration>,
    fallback: Vec<OsString>,
}

/// Splits the hook-call command line. `call` is `None` when the flags are incomplete or malformed, which leaves the wrapped command to run exactly as it would have without this client; `--response-timeout-ms` exists for tests of the lost-request path and is never written by an installer.
fn parse_hook_args(args: &[OsString]) -> Option<HookArgs> {
    parse_hook_args_with(args, &|key| std::env::var(key).ok())
}

/// [`parse_hook_args`] with the environment read through `env`, so a test sets a variable without touching the process.
fn parse_hook_args_with(args: &[OsString], env: &dyn Fn(&str) -> Option<String>) -> Option<HookArgs> {
    let split = args.iter().position(|a| a == "--")?;
    let (flags, fallback) = (&args[..split], args[split + 1..].to_vec());
    let (mut harness, mut event, mut entry, mut script_dir) = (None, None, None, None);
    let mut response_timeout = None;
    let mut limit = None;
    let mut ok = true;
    let mut it = flags.iter();
    while let Some(flag) = it.next() {
        let value = it.next().map(|v| jsstr::os_to_js(v));
        match (flag.to_str(), value) {
            (Some("--harness"), Some(v)) => harness = Some(v),
            (Some("--event"), Some(v)) => event = Some(v),
            (Some("--entry"), Some(v)) => entry = Some(v),
            (Some("--script-dir"), Some(v)) => script_dir = Some(v),
            (Some("--response-timeout-ms"), Some(v)) => match v.parse::<u64>() {
                Ok(ms) => response_timeout = Some(Duration::from_millis(ms)),
                Err(_) => ok = false,
            },
            (Some("--hook-limit-ms"), Some(v)) => match v.parse::<u64>() {
                Ok(ms) if ms > 0 => limit = Some(Duration::from_millis(ms)),
                _ => ok = false,
            },
            _ => ok = false,
        }
    }
    let call = match (ok, harness, event, entry) {
        (true, Some(harness), Some(event), Some(entry)) => {
            let response_timeout = response_timeout.unwrap_or_else(|| client::response_timeout_for(&harness, env));
            let call = client::Call { harness, event, entry, script_dir, response_timeout, deadline: None };
            Some(call)
        }
        _ => None,
    };
    Some(HookArgs { call, limit, fallback })
}

/// A hook call: relay it, or run the wrapped command.
fn run_hook(hook: HookArgs, main_start: Instant) -> i32 {
    if let Some(call) = &hook.call {
        out::set_context(&call.harness, &call.event);
    }
    let host = hook.call.as_ref().map_or(("", ""), |c| (c.harness.as_str(), c.event.as_str()));
    out::set_deadline(fallback::Opts::for_call(host.0, host.1, main_start, hook.limit).deadline);
    if let Some(call) = hook.call.as_ref().filter(|c| startup_entry::is_startup(c)) {
        return startup_entry::run(hook.fallback.clone(), main_start, call, hook.limit);
    }
    let Some(call) = hook.call else {
        let opts = fallback::Opts { event: None, ..fallback::Opts::for_call("", "", main_start, hook.limit) };
        return fallback::run(&hook.fallback, fallback::Input::Untouched, "bad-flags", &opts);
    };
    let opts = fallback::Opts::for_call(&call.harness, &call.event, main_start, hook.limit);
    let input = fallback::read_stdin(protocol::MAX_FRAME_BYTES, opts.deadline);
    let fallback::Input::Read { bytes, more: false } = input else {
        let reason = match input {
            fallback::Input::Untouched => "stdin-error",
            fallback::Input::TimedOut => "stdin-timeout",
            fallback::Input::Read { .. } => "stdin-too-large",
        };
        return fallback::run(&hook.fallback, input, reason, &opts);
    };
    // Node would decode invalid UTF-8 with replacement characters; the command it wraps still gets the bytes exactly as they came.
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) => return fallback::run(&hook.fallback, fallback::Input::Read { bytes: e.into_bytes(), more: false }, "stdin-not-utf8", &opts),
    };
    // The relay may not outlast the call's one deadline, whatever the response timeout says.
    let call = client::Call { deadline: opts.deadline, ..call };
    let (ending, pipe) = client::relay(call, &text, main_start);
    match ending {
        client::Ending::Served(code) => code,
        client::Ending::Fallback(reason) => {
            let opts = fallback::Opts { pipe, ..opts };
            fallback::run(&hook.fallback, fallback::Input::Read { bytes: text.into_bytes(), more: false }, reason, &opts)
        }
    }
}

fn main() {
    let main_start = Instant::now();
    out::install_panic_hook();
    let raw: Vec<OsString> = std::env::args_os().skip(1).collect();
    let code = match raw.first().and_then(|a| a.to_str()) {
        #[cfg(windows)]
        Some("--session-start-owner-v1") => startup_owner::run(&raw[1..]),
        #[cfg(windows)]
        Some("--process-rows-v1") => proc_query::rows_main(),
        #[cfg(windows)]
        Some("--process-info-v1") => proc_query::info_main(&raw[1..]),
        #[cfg(not(windows))]
        Some("--process-rows-v1" | "--process-info-v1") => {
            let _ = out::stderr_diagnostic(b"tg-hook: the process queries are Windows-only\n");
            2
        }
        Some("--selftest") => {
            println!(
                "{}",
                serde_json::json!({
                    "ok": true,
                    "name": env!("CARGO_PKG_NAME"),
                    "version": env!("CARGO_PKG_VERSION"),
                    "build": option_env!("TG_PACKAGE_VERSION").unwrap_or(""),
                    "platform": NODE_PLATFORM,
                    "arch": NODE_ARCH,
                    "protocol": protocol::PROTOCOL_VERSION,
                    "harnessProtocol": protocol::HARNESS_PROTOCOL_VERSION,
                    "slots": protocol::SERVER_SLOTS
                })
            );
            0
        }
        Some("--selftest-panic") => {
            // A hidden mode for tests: panics after setting the context, to prove a panic answers fail-open.
            out::set_context(raw.get(1).and_then(|a| a.to_str()).unwrap_or(""), raw.get(2).and_then(|a| a.to_str()).unwrap_or(""));
            panic!("selftest panic");
        }
        Some("--selftest-vectors") => selftest::run_vectors(),
        Some("--selftest-real") => selftest::run_real(&raw[1..].iter().map(|a| jsstr::os_to_js(a)).collect::<Vec<_>>()),
        Some("--selftest-env") => selftest::run_env(),
        _ => match parse_hook_args(&raw) {
            Some(hook) => run_hook(hook, main_start),
            None if raw.is_empty() => {
                // Some hosts execute a hook's `command` but drop its separate `args` array. With no event or command to run, fail open with the valid no-op response so one foreign hook config cannot block every tool call.
                out::fail_open()
            }
            None => {
                let _ = out::stderr_diagnostic(format!("{USAGE}\n").as_bytes());
                out::fail_open()
            }
        },
    };
    out::finish(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn internal_owner_argv_cannot_enter_the_legacy_fallback_parser() {
        assert!(parse_hook_args(&args(&["--session-start-owner-v1", "123", "node.exe", "entry.mjs", "hook", "session_start",])).is_none());
    }

    #[test]
    fn an_installed_command_line_waits_the_shipping_response_timeout() {
        let hook = parse_hook_args(&args(&["--harness", "codex", "--event", "PreToolUse", "--entry", "/d/token-goat.mjs", "--", "node", "shim.cjs"])).unwrap();
        let call = hook.call.unwrap();
        assert_eq!(call.response_timeout, Duration::from_millis(120_000));
        assert_eq!(call.response_timeout, client::RESPONSE_TIMEOUT);
        assert_eq!((call.harness.as_str(), call.event.as_str(), call.entry.as_str(), call.script_dir), ("codex", "PreToolUse", "/d/token-goat.mjs", None));
        assert_eq!(hook.fallback, args(&["node", "shim.cjs"]));
    }

    /// HAND-DERIVED from src/hook_client.ts::responseTimeoutFor and src/env.ts::envInt; tests/native_hook_answer_limits.test.ts runs the same rows through the Node function.
    #[test]
    fn the_response_timeout_table_gives_each_row_its_limit() {
        let rows: Vec<serde_json::Value> = serde_json::from_str(include_str!("../response_timeouts.json")).unwrap();
        assert!(rows.len() >= 15, "the shared table lost rows");
        for row in rows {
            let (harness, env, ms) = (row["harness"].as_str().unwrap(), row["env"].as_str().map(String::from), row["ms"].as_u64().unwrap());
            let read = |key: &str| if key == "TOKEN_GOAT_COPILOT_HOOK_CLIENT_TIMEOUT_MS" { env.clone() } else { None };
            let hook = parse_hook_args_with(&args(&["--harness", harness, "--event", "e", "--entry", "x", "--", "n"]), &read).unwrap();
            let got = hook.call.unwrap().response_timeout;
            assert_eq!(got, Duration::from_millis(ms), "{harness} with {env:?}: {}", row["why"]);
        }
    }

    /// HAND-DERIVED: the test flag still wins over the Copilot CLI default and its variable.
    #[test]
    fn the_test_knob_beats_the_copilot_cli_limit() {
        let read = |_: &str| Some("5000".to_string());
        let flags = ["--response-timeout-ms", "500", "--harness", "copilot_cli", "--event", "e", "--entry", "x", "--", "n"];
        assert_eq!(parse_hook_args_with(&args(&flags), &read).unwrap().call.unwrap().response_timeout, Duration::from_millis(500));
    }

    #[test]
    fn the_test_knob_sets_the_response_timeout() {
        let hook = parse_hook_args(&args(&["--harness", "kimi", "--event", "e", "--entry", "x", "--response-timeout-ms", "500", "--", "n"])).unwrap();
        assert_eq!(hook.call.unwrap().response_timeout, Duration::from_millis(500));
    }

    #[test]
    fn a_hook_limit_flag_parses_to_a_duration_or_leaves_the_wrapped_command_alone() {
        let with = |v: &str| {
            let flags = ["--harness", "kimi", "--event", "e", "--entry", "x", "--hook-limit-ms", v, "--", "n"];
            parse_hook_args(&args(&flags)).unwrap()
        };
        assert_eq!(with("300").limit, Some(Duration::from_millis(300)));
        assert_eq!(with("18446744073709551615").limit, Some(Duration::from_millis(u64::MAX)));
        for bad in ["0", "-5", "abc", "", "1.5", "18446744073709551616"] {
            let hook = with(bad);
            assert!(hook.call.is_none() && hook.limit.is_none(), "{bad:?} must not set a limit");
            assert_eq!(hook.fallback, args(&["n"]));
        }
    }

    #[test]
    fn flags_that_do_not_describe_a_call_leave_only_the_wrapped_command() {
        for list in [
            &["--harness", "kimi", "--event", "e", "--", "n"][..],
            &["--harness", "kimi", "--event", "e", "--entry", "x", "--odd", "y", "--", "n"],
            &["--harness", "kimi", "--event", "e", "--entry", "--", "n"],
        ] {
            let hook = parse_hook_args(&args(list)).unwrap();
            assert!(hook.call.is_none(), "{list:?}");
            assert_eq!(hook.fallback, args(&["n"]));
        }
        assert!(parse_hook_args(&args(&["--harness", "kimi"])).is_none());
    }
}
