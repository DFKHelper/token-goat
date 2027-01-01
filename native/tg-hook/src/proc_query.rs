//! Process rows and one process's facts from a single kernel snapshot (Windows only).
//!
//! `--process-rows-v1` prints a header, one `pid ppid createdMs` line for each process with a
//! creation time, then `end <count>`. `--process-info-v1 <pid>` prints one JSON line. Both exit
//! non-zero with nothing on stdout when an exact answer cannot be made.

use std::ffi::{OsString, c_void};
use std::io::Write;
use std::mem::size_of;

use windows_sys::Wdk::System::SystemInformation::{NtQuerySystemInformation, SystemProcessInformation};
use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessCommandLineInformation};
use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

use crate::out;

const _: () = assert!(size_of::<usize>() == 8, "the snapshot record is read in its 64-bit layout");

const ROWS_HEADER: &str = "tg-process-rows-v1";
const STATUS_SUCCESS: i32 = 0;
const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
const STATUS_ACCESS_DENIED: i32 = 0xC000_0022_u32 as i32;
/// FILETIME ticks (100 ns each) between 1601-01-01 and 1970-01-01.
const UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;
const TICKS_PER_MICRO: i64 = 10;
const TICKS_PER_MILLI: i64 = 10_000;
const MICROS_PER_SECOND: i64 = 1_000_000;
const SECONDS_PER_DAY: i64 = 86_400;
const INITIAL_SNAPSHOT_BYTES: usize = 512 * 1024;
const SNAPSHOT_SLACK_BYTES: usize = 64 * 1024;
const SNAPSHOT_ATTEMPTS: usize = 4;
/// A command line is at most 32,767 UTF-16 units (65,534 bytes), plus the UNICODE_STRING header.
const COMMAND_LINE_BYTES: usize = 64 * 1024 + 64;

/// The x64 and arm64 `SYSTEM_PROCESS_INFORMATION` record through `WorkingSetSize`. The `_`
/// fields cover the bytes between the fields that are read, so every offset matches the record.
#[repr(C)]
#[derive(Clone, Copy)]
struct ProcessEntry {
    next_entry_offset: u32,
    _threads_to_cycle_time: [u8; 28],
    create_time: u64,
    _user_time_to_base_priority: [u8; 40],
    unique_process_id: usize,
    inherited_from_unique_process_id: usize,
    _handle_count_to_peak_working_set: [u8; 48],
    working_set_size: usize,
}

/// The kernel's `UNICODE_STRING` on a 64-bit target: two u16 fields, then a pointer.
#[repr(C)]
#[derive(Clone, Copy)]
struct UnicodeString {
    length: u16,
    _maximum_length: u16,
    buffer: *mut u16,
}

/// One process from the snapshot.
struct Row {
    pid: u32,
    ppid: u32,
    /// FILETIME ticks of the creation time; zero when the kernel has none.
    create_time: u64,
    working_set: u64,
}

/// Prints the process rows and exits.
pub fn rows_main() -> ! {
    match snapshot() {
        Some(rows) => emit(&rows_text(&rows)),
        None => fail("tg-hook: the process snapshot failed"),
    }
}

/// Prints the `--process-info-v1` line for the one pid in `args`.
pub fn info_main(args: &[OsString]) -> ! {
    let pid = match args {
        [arg] => arg.to_str().and_then(parse_pid),
        _ => None,
    };
    let Some(pid) = pid else { fail("usage: tg-hook --process-info-v1 <pid>") };
    match info_line(pid) {
        Some(line) => emit(&format!("{line}\n")),
        None => fail("tg-hook: no exact answer for that pid"),
    }
}

fn emit(text: &str) -> ! {
    let written = std::io::stdout().write_all(text.as_bytes());
    out::finish(if written.is_ok() { 0 } else { 1 })
}

fn fail(message: &str) -> ! {
    let _ = out::stderr_diagnostic(format!("{message}\n").as_bytes());
    out::finish(1)
}

/// Accepts a canonical decimal pid only: ASCII digits, non-zero, and within a u32.
fn parse_pid(arg: &str) -> Option<u32> {
    if arg.is_empty() || !arg.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    arg.parse::<u32>().ok().filter(|&pid| pid != 0)
}

fn rows_text(rows: &[Row]) -> String {
    let lines: Vec<String> = rows.iter().filter(|row| row.create_time != 0).map(|row| format!("{} {} {}", row.pid, row.ppid, unix_ms(row.create_time))).collect();
    let body: String = lines.iter().map(|line| format!("{line}\n")).collect();
    format!("{ROWS_HEADER}\n{body}end {}\n", lines.len())
}

/// The `--process-info-v1` line for `pid`, or `None` when no exact answer can be made.
fn info_line(pid: u32) -> Option<String> {
    let rows = snapshot()?;
    let Some(row) = rows.iter().find(|row| row.pid == pid) else {
        return Some(gone_line(pid));
    };
    if row.create_time == 0 {
        return None;
    }
    let command_line = command_line_of(row).ok()?;
    let created = iso_from_ticks(row.create_time);
    Some(found_line(pid, command_line.as_deref(), &created, row.working_set))
}

fn gone_line(pid: u32) -> String {
    format!(r#"{{"v":1,"pid":{pid},"status":"gone"}}"#)
}

fn found_line(pid: u32, command_line: Option<&str>, created_iso: &str, rss: u64) -> String {
    let command_line = command_line.map_or_else(|| "null".to_owned(), json_string);
    format!(r#"{{"v":1,"pid":{pid},"status":"found","commandLine":{command_line},"createdIso":{created},"rssBytes":{rss}}}"#, created = json_string(created_iso),)
}

/// A JSON string literal with every character escaped as JSON requires.
fn json_string(text: &str) -> String {
    serde_json::Value::String(text.to_owned()).to_string()
}

/// Every process record in one `NtQuerySystemInformation(SystemProcessInformation)` snapshot.
fn snapshot() -> Option<Vec<Row>> {
    walk_snapshot(|buf| {
        let mut needed: u32 = 0;
        // SAFETY: buf is writable for its length, and the kernel writes no more than that.
        let status = unsafe { NtQuerySystemInformation(SystemProcessInformation, buf.as_mut_ptr().cast::<c_void>(), u32::try_from(buf.len()).ok()?, &mut needed) };
        Some((status, needed))
    })
}

/// Runs `query` on a buffer that grows on a length mismatch. Any other failing status, access denied included, gives no snapshot.
fn walk_snapshot(mut query: impl FnMut(&mut [u8]) -> Option<(i32, u32)>) -> Option<Vec<Row>> {
    let mut capacity = INITIAL_SNAPSHOT_BYTES;
    for _ in 0..SNAPSHOT_ATTEMPTS {
        let mut buf = vec![0u8; capacity];
        let (status, needed) = query(&mut buf)?;
        if status == STATUS_SUCCESS {
            return parse_snapshot(&buf);
        }
        if status != STATUS_INFO_LENGTH_MISMATCH {
            return None;
        }
        capacity = (needed as usize).max(capacity) + SNAPSHOT_SLACK_BYTES;
    }
    None
}

/// Walks the records in `buf`, each `NextEntryOffset` bytes after the last; `None` when a
/// record does not fit in the buffer, a step is shorter than a record, or a pid does not fit in a u32.
fn parse_snapshot(buf: &[u8]) -> Option<Vec<Row>> {
    let mut rows = Vec::new();
    let mut offset = 0usize;
    loop {
        let entry: ProcessEntry = read_at(buf, offset)?;
        rows.push(Row {
            pid: u32::try_from(entry.unique_process_id).ok()?,
            ppid: u32::try_from(entry.inherited_from_unique_process_id).ok()?,
            create_time: entry.create_time,
            working_set: entry.working_set_size as u64,
        });
        let step = entry.next_entry_offset as usize;
        if step == 0 {
            return Some(rows);
        }
        if step < size_of::<ProcessEntry>() {
            return None;
        }
        offset = offset.checked_add(step)?;
    }
}

/// Reads a `T` at `offset`, or `None` when it does not fit in `buf`.
fn read_at<T: Copy>(buf: &[u8], offset: usize) -> Option<T> {
    let end = offset.checked_add(size_of::<T>())?;
    let bytes = buf.get(offset..end)?;
    // SAFETY: `bytes` is exactly size_of::<T>() initialised bytes, and read_unaligned needs no
    // alignment. Every T read here is plain data, so any bit pattern is a valid value.
    Some(unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast::<T>()) })
}

/// The command line of the process `row` names: `Ok(None)` when the process is open and the kernel
/// withholds its command line. `Err` when it cannot be opened, the pid names another process, or the
/// query fails, so the caller asks PowerShell.
fn command_line_of(row: &Row) -> Result<Option<String>, ()> {
    command_line_with(row, |pid| {
        // SAFETY: OpenProcess takes no pointers; command_line_with closes the handle it gets.
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) }
    })
}

/// Reads the command line through the handle `open` gives for the row's pid; tests refuse the open.
fn command_line_with(row: &Row, open: impl Fn(u32) -> HANDLE) -> Result<Option<String>, ()> {
    let handle = open(row.pid);
    if handle.is_null() {
        return Err(());
    }
    let answer = read_through(handle, row);
    // SAFETY: the handle came from the open above and is closed exactly once.
    unsafe { CloseHandle(handle) };
    answer
}

/// Compares the handle's creation time with the snapshot's before reading anything from it.
fn read_through(handle: HANDLE, row: &Row) -> Result<Option<String>, ()> {
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: each out pointer refers to a FILETIME that lives on this stack frame.
    let ok = unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
    if ok == 0 {
        return Err(());
    }
    let created_ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    if created_ticks != row.create_time {
        return Err(());
    }
    command_line_from(handle)
}

/// Reads `ProcessCommandLineInformation`: a UNICODE_STRING whose characters sit in the same buffer.
fn command_line_from(handle: HANDLE) -> Result<Option<String>, ()> {
    let mut buf = vec![0u8; COMMAND_LINE_BYTES];
    // SAFETY: buf is writable for COMMAND_LINE_BYTES bytes; the length passed is that size.
    let status = unsafe { NtQueryInformationProcess(handle, ProcessCommandLineInformation, buf.as_mut_ptr().cast::<c_void>(), COMMAND_LINE_BYTES as u32, std::ptr::null_mut()) };
    if status == STATUS_ACCESS_DENIED {
        return Ok(None);
    }
    if status != STATUS_SUCCESS {
        return Err(());
    }
    let text: UnicodeString = read_at(&buf, 0).ok_or(())?;
    let length = usize::from(text.length);
    if length == 0 {
        return Ok(Some(String::new()));
    }
    if !length.is_multiple_of(2) {
        return Err(());
    }
    let base = buf.as_ptr() as usize;
    let start = (text.buffer as usize).checked_sub(base).ok_or(())?;
    let units = buf.get(start..start.checked_add(length).ok_or(())?).ok_or(())?;
    let (pairs, _) = units.as_chunks::<2>();
    let wide: Vec<u16> = pairs.iter().copied().map(u16::from_le_bytes).collect();
    Ok(Some(String::from_utf16_lossy(&wide)))
}

/// Unix milliseconds of a FILETIME tick count, rounded down as `DateTimeOffset.ToUnixTimeMilliseconds` rounds.
fn unix_ms(ticks: u64) -> i64 {
    (ticks as i64 - UNIX_EPOCH_TICKS).div_euclid(TICKS_PER_MILLI)
}

fn unix_micros(ticks: u64) -> i64 {
    (ticks as i64 - UNIX_EPOCH_TICKS).div_euclid(TICKS_PER_MICRO)
}

/// `ToUniversalTime().ToString('o')` of a CIM creation date: seven fraction digits, the last zero.
fn iso_from_ticks(ticks: u64) -> String {
    let micros = unix_micros(ticks);
    let seconds = micros.div_euclid(MICROS_PER_SECOND);
    let micro = micros.rem_euclid(MICROS_PER_SECOND);
    let day_seconds = seconds.rem_euclid(SECONDS_PER_DAY);
    let (year, month, day) = civil_from_days(seconds.div_euclid(SECONDS_PER_DAY));
    let hour = day_seconds / 3_600;
    let minute = (day_seconds % 3_600) / 60;
    let second = day_seconds % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{micro:06}0Z")
}

/// Civil (year, month, day) for a day count since 1970-01-01 (H. Hinnant's civil_from_days).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::offset_of;

    /// FILETIME ticks for `unix_seconds` after the epoch plus `extra_ticks`.
    fn ticks(unix_seconds: i64, extra_ticks: i64) -> u64 {
        (UNIX_EPOCH_TICKS + unix_seconds * 10_000_000 + extra_ticks) as u64
    }

    /// One x64 snapshot record, with only the fields the parser reads set.
    fn record(next: u32, create: u64, pid: u64, ppid: u64, working_set: u64) -> Vec<u8> {
        let mut bytes = vec![0u8; size_of::<ProcessEntry>()];
        bytes[0..4].copy_from_slice(&next.to_le_bytes());
        bytes[32..40].copy_from_slice(&create.to_le_bytes());
        bytes[80..88].copy_from_slice(&pid.to_le_bytes());
        bytes[88..96].copy_from_slice(&ppid.to_le_bytes());
        bytes[144..152].copy_from_slice(&working_set.to_le_bytes());
        bytes
    }

    #[test]
    fn entry_layout_matches_the_x64_record() {
        assert_eq!(size_of::<ProcessEntry>(), 152);
        assert_eq!(offset_of!(ProcessEntry, create_time), 32);
        assert_eq!(offset_of!(ProcessEntry, unique_process_id), 80);
        assert_eq!(offset_of!(ProcessEntry, inherited_from_unique_process_id), 88);
        assert_eq!(offset_of!(ProcessEntry, working_set_size), 144);
    }

    #[test]
    fn a_refused_open_gives_no_exact_answer() {
        use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, SetLastError};
        let row = Row { pid: 4, ppid: 0, create_time: ticks(1_700_000_000, 0), working_set: 4096 };
        let answer = command_line_with(&row, |_| {
            // SAFETY: SetLastError only writes this thread's last-error value.
            unsafe { SetLastError(ERROR_ACCESS_DENIED) };
            std::ptr::null_mut()
        });
        assert!(answer.is_err(), "a pid that cannot be opened must give no exact answer");
    }

    #[test]
    fn snapshot_walk_follows_next_entry_offsets_and_stops_at_zero() {
        let bytes = [record(152, 7, 4, 0, 4096), record(0, 9, 1234, 4, 8192)].concat();
        let rows = parse_snapshot(&bytes).expect("two records parse");
        assert_eq!(rows.len(), 2);
        let second = &rows[1];
        assert_eq!((second.pid, second.ppid, second.create_time, second.working_set), (1234, 4, 9, 8192));
    }

    #[test]
    fn snapshot_walk_refuses_a_record_that_runs_past_the_buffer() {
        assert!(parse_snapshot(&record(4096, 7, 4, 0, 4096)).is_none());
    }

    #[test]
    fn snapshot_walk_refuses_a_step_shorter_than_the_record() {
        let bytes = [record(100, 7, 4, 0, 4096), vec![0u8; 100]].concat();
        assert!(parse_snapshot(&bytes).is_none());
    }

    #[test]
    fn rows_text_skips_rows_without_a_creation_time_and_counts_the_rest() {
        let rows = [Row { pid: 0, ppid: 0, create_time: 0, working_set: 0 }, Row { pid: 4, ppid: 0, create_time: ticks(1_704_067_200, 1_234_567), working_set: 1 }];
        assert_eq!(rows_text(&rows), "tg-process-rows-v1\n4 0 1704067200123\nend 1\n");
    }

    #[test]
    fn rows_text_with_no_processes_still_states_its_count() {
        assert_eq!(rows_text(&[]), "tg-process-rows-v1\nend 0\n");
    }

    #[test]
    fn iso_keeps_microseconds_and_a_zero_seventh_digit() {
        assert_eq!(iso_from_ticks(ticks(1_704_067_200, 1_234_567)), "2024-01-01T00:00:00.1234560Z");
        assert_eq!(iso_from_ticks(ticks(0, 0)), "1970-01-01T00:00:00.0000000Z");
    }

    #[test]
    fn iso_handles_a_leap_day() {
        assert_eq!(iso_from_ticks(ticks(951_825_600, 0)), "2000-02-29T12:00:00.0000000Z");
    }

    #[test]
    fn found_line_is_one_json_object_with_the_command_line_escaped() {
        let line = found_line(1234, Some("a \"b\" \u{e9}"), "2024-01-01T00:00:00.1234560Z", 4096);
        assert_eq!(line, r#"{"v":1,"pid":1234,"status":"found","commandLine":"a \"b\" é","createdIso":"2024-01-01T00:00:00.1234560Z","rssBytes":4096}"#,);
    }

    #[test]
    fn found_line_writes_null_when_the_command_line_is_withheld() {
        let line = found_line(4, None, "2024-01-01T00:00:00.0000000Z", 1);
        assert!(line.contains(r#""commandLine":null,"#), "{line}");
    }

    #[test]
    fn gone_line_names_only_the_version_pid_and_status() {
        assert_eq!(gone_line(1234), r#"{"v":1,"pid":1234,"status":"gone"}"#);
    }

    #[test]
    fn parse_pid_accepts_only_nonzero_ascii_digits_that_fit_a_u32() {
        assert_eq!(parse_pid("1234"), Some(1234));
        assert_eq!(parse_pid("4294967295"), Some(u32::MAX));
        for bad in ["", "0", "-1", "+5", " 5", "12a", "4294967296", "\u{661}\u{662}"] {
            assert_eq!(parse_pid(bad), None, "{bad:?}");
        }
    }

    /// Access denied from the kernel gives no snapshot, so no pid can be reported gone from it.
    #[test]
    fn access_denied_snapshot_gives_no_rows() {
        assert!(walk_snapshot(|_| Some((STATUS_ACCESS_DENIED, 0))).is_none());
    }
}
