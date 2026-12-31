// Run suggested `token-goat …` commands through a real POSIX shell and a real PowerShell, each with a `token-goat` function standing in for the binary, and return the argv each shell handed it. An oracle independent of quotedArg: a value reaches the command as written only if both shells agree with the literal reading of its quotes.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads'

import { resolveWindowsBash } from '../../src/shell.js'
import { ciSet } from '../setup/ci-run.js'
import { powershellForParsing } from './powershell_parse.js'

/** bash rather than /bin/sh, since the stand-in function is named `token-goat`: bash accepts that name, while Ubuntu's dash ("Bad function name") and macOS's POSIX-mode bash ("not a valid identifier") refuse it and fail every command. Null when no bash is available here; on CI that throws instead, as a missing PowerShell does, because a silent skip would hide the oracle being gone. */
function posixShell(): string | null {
  const sh = process.platform === 'win32' ? resolveWindowsBash() : fs.existsSync('/bin/bash') ? '/bin/bash' : null
  if (sh === null && ciSet(process.env)) throw new Error('bash is required on CI to run token-goat suggestions through a POSIX shell, but none was found')
  return sh
}

/** The POSIX shell to run suggestions through, or null when none is available here. */
export const POSIX_SH: string | null = posixShell()

/** A FIFO nothing ever writes, made once per test process and removed at exit. A read on it waits out its timeout and returns nothing, so it is the fork-free clock every shell poll loop in these rows ticks on (TICK_FN). Its path must exist before any shell reads it: `<>` on a missing path creates a regular file, which answers at once and turns a wait into a spin. */
const TICK_FIFO: string | null = POSIX_SH === null ? null : makeTickFifo(POSIX_SH)

function makeTickFifo(sh: string): string {
  const fifo = path.join(os.tmpdir(), `tg-tick-${process.pid}-${randomBytes(4).toString('hex')}`).replace(/\\/g, '/')
  const made = spawnSync(sh, ['-c', 'mkfifo "$1"', 'mkfifo', fifo], { windowsHide: true, timeout: 30_000 })
  if (made.status !== 0) throw new Error(`could not make the tick FIFO ${fifo}: ${made.stderr ?? ''}${made.error ? ` ${made.error.message}` : ''}`)
  process.once('exit', () => fs.rmSync(fifo, { force: true }))
  return fifo
}

/** Defines `tg_tick`, a wait of about 0.1 s that runs no process: a builtin read on TICK_FIFO times out. A poll loop that called `sleep 0.1` forked once per tick, and under load each fork took seconds, so the loop's wall time was the fork's latency rather than the clock. A shell with no fractional timed read (dash, whose `read -t` is an option error, or bash 3.2) sleeps 0.1 s instead, one fork per tick, since the read there returns at once and the loop would spin. */
export const TICK_FN = TICK_FIFO === null ? 'tg_tick() { :; }' : `tg_tick() { if [ "\${BASH_VERSINFO:-0}" -ge 4 ]; then read -r -t 0.1 tg_tk <>'${TICK_FIFO}' || :; else sleep 0.1; fi; }`

/** The PowerShell to run suggestions through, or null when none can run here (it throws on CI instead, see powershellForParsing). */
export const POWERSHELL: string | null = powershellForParsing()

/** What a shell printed for one command: the argv of every `token-goat` call it made, and any other stdout line, which only a command the suggestion smuggled in writes. */
export interface ShellRun {
  calls: string[][]
  stray: string[]
}

const END = '@@TG_END@@'

/** Split one shell's stdout into a run per command, at the END line each command is followed by. */
function splitRuns(stdout: string, decode: (payload: string) => string[], count: number, failure: string): ShellRun[] {
  const runs: ShellRun[] = []
  let cur: ShellRun = { calls: [], stray: [] }
  for (const line of stdout.split(/\r?\n/)) {
    if (line === END) {
      runs.push(cur)
      cur = { calls: [], stray: [] }
    } else if (line.startsWith('CALL:')) cur.calls.push(decode(line.slice(5)))
    else if (line !== '') cur.stray.push(line)
  }
  if (runs.length !== count) throw new Error(`shell ran ${runs.length} of ${count} commands: ${failure}`)
  return runs
}

const SIGNAL_NAMES: Readonly<Record<number, string>> = { 1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 6: 'SIGABRT', 9: 'SIGKILL', 13: 'SIGPIPE', 15: 'SIGTERM' }

/** MSYS reports a native parent that its shell was ended by signal N as status N*256, never as a signal name. A real exit status is 0-255, so a positive multiple of 256 is a signal, named here so a failure says what ended the shell; the same number also results when the runtime itself ends a process with exit value 1 (its two bytes are swapped for a native parent, pinfo.cc), so status 256 is named as either, and the shell's own stderr is part of the failure. */
function signalFromStatus(status: number | null | undefined): string {
  if (status === null || status === undefined || status < 256 || status % 256 !== 0) return ''
  const signal = status / 256
  // Status 256 is also what a native parent reads when the MSYS runtime ends its process with exit value 1 on a fatal error of its own, which no trap can stop; the status alone cannot tell the two apart.
  if (signal === 1) return `ended with status 256: SIGHUP, or a fatal error inside the shell's own runtime, which reads the same`
  return `killed by ${SIGNAL_NAMES[signal] ?? `signal ${signal}`} (status ${status})`
}

/** Why a shell run stopped short, so a timeout or a kill reads as one instead of as an empty stderr. */
function spawnFailure(res: { stderr?: string | null; error?: Error | null | undefined; signal?: string | null; status?: number | null }): string {
  const ended = res.signal ? `killed by ${res.signal}` : signalFromStatus(res.status)
  const parts = [(res.stderr ?? '').trim(), res.error ? `spawn error: ${res.error.message}` : '', ended]
  return parts.filter((p) => p !== '').join('; ') || `exit status ${res.status}`
}

/** Commands sharing one subshell: a fork per command cost Git Bash about 34 ms idle and enough under full-suite load to cross the 120 s cap partway through 184 commands. */
const SH_CHUNK = 16

/** Seconds past the spawn timeout the shell's own `TG_BUDGET_S` deadline allows: the timeout kills a live run first, so the deadline only ever fires when the parent died and could not kill it. A parent check cannot stand in: under Git Bash a native parent reads as `$PPID` 1, so `kill -0` on it fails at once and would end every live run. */
const SH_BUDGET_SLACK_S = 15

/** Builtins only, since a process per argument made a few hundred commands take minutes under Git Bash: a call is `C<argc>` then each argument, every field NUL-terminated (no value holds NUL), `E<n>` ends command n's run, and `X` ends a chunk. The shell exits on its own once `$SECONDS` passes `TG_BUDGET_S` (default 600), so a run whose parent died cannot spin forever. Each chunk runs in a subshell, so a command that ends it cannot end the other chunks; a command can only change what its chunk mates see by smuggling in a statement, which already changes its own argv. */
export const SH_SCRIPT = [
  // The budget counts from here, not from the shell process: a shell that took longer than its budget to start would otherwise end on its first check, before any command ran.
  'SECONDS=0',
  "token-goat() { printf '\\0C%d\\0' \"$#\"; printf '%s\\0' \"$@\"; }",
  '[ -n "${TG_N+x}" ] || exit 1',
  'case "$TG_N" in *[!0-9]*) exit 1 ;; esac',
  '[ -n "${TG_CHUNK+x}" ] || TG_CHUNK=16',
  '[ "$TG_CHUNK" -gt 0 ] 2>/dev/null || exit 1',
  'case "$TG_CHUNK" in *[!0-9]*) exit 1 ;; esac',
  '[ -n "${TG_BUDGET_S+x}" ] || TG_BUDGET_S=600',
  'case "$TG_BUDGET_S" in "" | *[!0-9]*) exit 1 ;; esac',
  'tg_chunk=$((10#$TG_CHUNK))',
  'tg_i=0',
  'while [ "$tg_i" -lt "$TG_N" ]; do',
  '  [ "$SECONDS" -lt "$TG_BUDGET_S" ] || exit 1',
  '  (',
  '    tg_end=$((tg_i + tg_chunk))',
  '    while [ "$tg_i" -lt "$TG_N" ] && [ "$tg_i" -lt "$tg_end" ]; do',
  '      tg_k=$tg_i',
  '      eval "tg_c=\\"\\$TG_CMD_$tg_k\\""',
  '      eval "$tg_c"',
  "      printf '\\0E%d\\0' \"$tg_k\"",
  '      tg_i=$((tg_k + 1))',
  '    done',
  '  ) 2>/dev/null',
  "  printf '\\0X\\0'",
  '  tg_next=$((tg_i + tg_chunk))',
  '  [ "$tg_next" -gt "$tg_i" ] 2>/dev/null || exit 1',
  '  tg_i=$tg_next',
  'done',
].join('\n')

/** The variable naming a run's owner token: every process the run starts inherits it, so a cleanup can find them all after a timeout killed only the outer shell. */
export const OWNER_VAR = 'TG_SHARGV_OWNER'

/** Defines `tg_live PID`, true while the pid runs: a zombie is gone, and so is a pid with no /proc entry; a present entry whose stat reads empty is unknown, so it answers alive and the caller re-reads it, since under load MSYS keeps answering kill -0 for one that already exited, which cannot decide it; macOS has no /proc, so it asks `ps` for the state, since a killed child of a parent that is blocked in a synchronous wait (the test process inside spawnSync) stays a zombie and kill -0 answers yes for it; an empty or failed listing falls through to kill -0. */
export const SH_LIVE = 'tg_live() { tg_proc=${TG_PROC_ROOT:-/proc}; if [ -r /proc/self/stat ]; then tg_st=; read -r tg_st 2>/dev/null < "$tg_proc/$1/stat"; if [ -z "$tg_st" ]; then [ -d "$tg_proc/$1" ] || return 1; return 0; fi; case "${tg_st##*) }" in Z*) return 1 ;; esac; else tg_st=$(ps -o stat= -p "$1" 2>/dev/null | { read -r tg_st _ && echo "$tg_st"; }); case "$tg_st" in Z*) return 1 ;; esac; fi; kill -0 "$1" 2>/dev/null; }'

/** The shell loop (builtins only, no awk fork) that finds kin of the owned set from a PID PPID PGID listing (`ps -e` under MSYS, whose columns are PID PPID PGID WINPID ...; `ps -A -o pid=,ppid=,pgid=,stat=` elsewhere, since a procps `ps -e` prints PID TTY TIME CMD and its second column is no parent, which left the scan blind on Linux, and a BSD `ps -e` adds the environment to a listing of only the caller's processes that have a terminal, which left it blind on macOS where a test child has none): prints `L pid` for an owned process leading its own group, and `K pid` for a live process that is a child of an owned or killed pid or sits in a group an owned leader led. Under MSYS a process shows in stat (with its parent and group) one to several seconds before its environment is readable, so a child its parent started just before being killed is kin here long before the token scan can see it. */
const KIN_SH = 'tg_seeds=" $tg_found $tg_all "; tg_lead=" $tg_leaders "; while read -r tg_a tg_b tg_c tg_d tg_r; do case $tg_a in "" | *[!0-9]*) continue ;; esac; case "$tg_d $tg_r" in *defunct* | Z*) continue ;; esac; case $tg_seeds in *" $tg_a "*) [ "$tg_c" = "$tg_a" ] && tg_leaders="$tg_leaders $tg_a" ;; *) tg_kn=; case $tg_seeds in *" $tg_b "*) tg_kn=1 ;; esac; case $tg_lead in *" $tg_c "*) tg_kn=1 ;; esac; [ -n "$tg_kn" ] || continue; case " $tg_found " in *" $tg_a "*) ;; *) tg_found="$tg_found $tg_a" ;; esac ;; esac; done <<EOF\n$tg_tbl\nEOF'

/** Stops then kills every process whose environment carries `${OWNER_VAR}=$TG_REAP_TOKEN`, rescanning so a child forked between scan and stop is caught, and exits 1 naming any it killed that are still alive ten seconds later, each with its process state and Windows pid and with what `kill -f` printed, so a failure explains itself (a zombie awaiting its reaper counts as gone, so does a pid with no /proc entry where /proc exists, and the report lists only pids still alive when it is written, since under load a killed process can finish exiting just after the deadline). A survivor at two seconds is killed again, under MSYS through the Win32 interface (`kill -f`), since a loaded Windows machine left a signalled Git Bash process running past five seconds; the CONT after the KILL wakes a stopped process that would otherwise sit on its pending signal. Matching the token instead of a recorded pid finds the chunk subshell a timeout orphaned and everything it started, reparented or not, and cannot hit an unrelated process that reused a dead one's pid. One `grep -z` pass over every /proc/<pid>/environ on Linux and under MSYS (a pass that grep did not finish, killed by a signal, is repeated and never read as finding nothing, since an earlier report had it die with SIGHUP and the empty answer ended the reap with the run still alive, a signal this round could not reproduce; the failure message now lists each attempt's exit status), since bash's `read` pulls a /proc file a byte at a time and that took a loaded Windows machine past a minute; `ps -E` on macOS. Once everything found is dead the scan runs once more and exits 0 only when it finds no live owned process outside the killed set, since a process forked after the last scan (a stop signal can land after a fork already began, and a loaded machine stretches the gap between scan and kill) would otherwise outlive the reap unseen; a process that scan finds is killed and the check repeats. Every scan, with or without /proc, also adds the kin found by KIN_SH, because the token scan alone cannot see an MSYS child in the seconds between its parent starting it and its environment becoming readable (a child started just before its parent was killed outlived the reap that way); the reap exits 0 only after two consecutive scans find nothing live outside the killed set, survivors are sent KILL again every second, and a run that keeps producing new processes fails after 20 rounds instead of looping. The kill's own argument list also stops the seeds and lists their descendants once more (tg_kids), because on Linux and macOS a child a seed forked after the last listing is handed to init or a subreaper the moment the seed dies, so a listing taken after the KILL cannot name it by parentage. The scan runs only after a failed run, so its cost never lands on a passing one. */
// The owned-token scan is one grep over every environ; only a scan that is killed on every try narrows by halves, each read in a subshell so a process whose environ read ends its reader costs that subshell, never this shell. A path no reader survives is judged by its start time against TG_REAP_SINCE and by its parent chain, and a live one that is neither proven foreign nor proven ours is named in the failure with its command line, so the reap never says all clean while one may be ours. The script travels in TG_REAP_BODY because MSYS cuts a -c argument at about 8 KB.
export const REAP_SCRIPT = [
  // A hangup must not end the cleanup, so it is ignored here and by every scan command the reap starts (an ignored signal is inherited across exec); SIGKILL stays unrefusable and is still named by the caller.
  "trap '' HUP",
  TICK_FN,  `tg_needle="${OWNER_VAR}=$TG_REAP_TOKEN"`,
  // The step the reap is on is written to the file the caller names in TG_REAP_STEP, so a reap that is ended for silence reports where it stood; unset, it writes nothing.
  'tg_at() { [ -z "$TG_REAP_STEP" ] || printf "%s\\n" "$1" >"$TG_REAP_STEP"; }',
  'tg_at start',
  'tg_skip=; tg_susp=',
  // The kin listing is taken by a command substitution whose only command is the listing (bash runs it in place, one fork) and read by builtins from a here-document, so a scan forks only the listing itself and leaves no file to remove at exit (a pipe, an awk and an exit-time rm each cost a fork, and a fork took seconds on a loaded Git Bash).
  'tg_leaders=; tg_listed=; tg_lastsig=',
  SH_LIVE,
  // The listing function holds one bare command; measured on bash 5.2.37 (msys) with a wrapper script as ps, the wrapper's parent was the main shell for this function form and for the inlined case alike, so the function costs one fork, not two.
  'case $OSTYPE in msys* | cygwin*) tg_ps() { ps -e; } ;; *) tg_ps() { ps -A -o pid=,ppid=,pgid=,stat=; } ;; esac',
  'tg_ps_env() { ps -wwAE -o pid= -o command= 2>/dev/null | while read -r tg_p tg_rest; do case " $tg_rest " in (*" $tg_needle "*) echo "$tg_p" ;; esac; done | xargs; }',
  `tg_kin() {`,
  '  tg_at kin-listing',
  `  tg_tbl=$(tg_ps); ${KIN_SH}`,
  '}',
  // Run inside the kill's own argument list, so its listing is the last one taken before the KILL: it stops the seeds, then lists every descendant of them and stops those too. A child forked after the loop's last listing has the seed as its parent only until the seed dies, since the kernel hands it to init or a subreaper at that instant (a zombie seed no longer owns it), so only a listing taken before the KILL can name it by parentage. It prints the pids found, which the kill ends with the seeds.',
  'tg_kids() {',
  '  kill -STOP "$@" 2>/dev/null',
  '  tg_kt=$(tg_ps); tg_ks=" $* "; tg_ko=; tg_km=1',
  '  while [ -n "$tg_km" ]; do',
  '    tg_km=',
  '    while read -r tg_a tg_b tg_c tg_d tg_r; do',
  '      case $tg_a in "" | *[!0-9]*) continue ;; esac',
  '      case "$tg_d $tg_r" in *defunct* | Z*) continue ;; esac',
  '      case $tg_ks in *" $tg_a "*) continue ;; esac',
  '      case $tg_ks in *" $tg_b "*) tg_ks="$tg_ks$tg_a "; tg_ko="$tg_ko $tg_a"; tg_km=1 ;; esac',
  '    done <<EOF',
  '$tg_kt',
  'EOF',
  '  done',
  '  [ -z "$tg_ko" ] || kill -STOP $tg_ko 2>/dev/null',
  '  echo "$tg_ko"',
  '}',
  // Runs the owned-token grep over the paths given inside a command substitution that also prints the status, so the substitution's own subshell is the grep's parent and a reader that ends its parent ends only that subshell, never this shell; a missing status marker means the reader was killed and reads as 137.
  'tg_gscan() {',
  'tg_raw=$(grep -lzxF -e "$tg_needle" "$@" 2>/dev/null; echo "@$?")',
  'case $tg_raw in',
  '*@[0-9]*) tg_rc=${tg_raw##*@}; tg_out=${tg_raw%@*} ;;',
  '*) tg_rc=137; tg_out= ;;',
  'esac',
  '}',
  // Reads one environ with cat in a subshell of its own and matches the token in memory, so this shell never opens it; a missing status marker means the reader was killed and the path is unreadable. After three such reads cat is used for every path, since grep itself is broken.
  'tg_leaf() {',
  'tg_ce=$(cat "$1" 2>/dev/null; echo "@$?")',
  'case $tg_ce in',
  '*@0) tg_nok=$((tg_nok + 1)); tg_leafok=$((tg_leafok + 1)); [ "$tg_leafok" -lt 3 ] || tg_catmode=1; case ${tg_ce%@*} in *"$tg_needle"*) tg_out_all="$tg_out_all $1" ;; esac ;;',
  '*) tg_x=${1#/proc/}; tg_skip="$tg_skip ${tg_x%/environ}"; tg_nbad=$((tg_nbad + 1)); [ "$tg_nbad" -lt 16 ] || tg_giveup=1 ;;',
  'esac',
  '}',
  // The list is already known to kill its reader: it is read as two halves, and a single path or catmode reads each path by cat.
  'tg_killed() {',
  'local h=$(($# / 2))',
  'if [ "$#" -le 1 ] || [ -n "$tg_catmode" ]; then for tg_y; do [ -z "$tg_giveup" ] || break; tg_leaf "$tg_y"; done; return 0; fi',
  'tg_bisect "${@:1:h}"; tg_bisect "${@:h+1}"',
  '}',
  'tg_bisect() {',
  '[ "$#" -gt 0 ] && [ -z "$tg_giveup" ] || return 0',
  'tg_gscan "$@"',
  'if [ "$tg_rc" -lt 128 ]; then tg_nok=$((tg_nok + 1)); tg_out_all="$tg_out_all $tg_out"; else tg_killed "$@"; fi',
  '}',
  'tg_parent() { tg_pp=; tg_pst=; read -r tg_pst 2>/dev/null < "/proc/$1/stat" || :; set -- ${tg_pst##*) }; tg_pp=$2; }',
  // Sorts the unreadable processes: one gone is dropped, one that started before the run began cannot carry its token, one whose parent chain reaches an owned or killed pid is ours and is added to the found set, and every other is a suspect that the verdict must name.
  'tg_judge() {',
  'tg_susp=',
  'for tg_p in $tg_skip; do',
  'tg_live "$tg_p" || continue',
  'tg_ts=$(stat -c %Y "/proc/$tg_p" 2>/dev/null); [ "${tg_ts:-9999999999}" -ge $((${TG_REAP_SINCE:-0} - 2)) ] || continue',
  'tg_q=$tg_p; tg_hops=0; tg_ours=',
  'while [ "$tg_hops" -lt 64 ]; do',
  'tg_parent "$tg_q"; tg_q=$tg_pp',
  'case $tg_q in "" | 0 | 1 | *[!0-9]*) break ;; esac',
  'case " $tg_all $tg_found " in *" $tg_q "*) tg_ours=1; break ;; esac',
  'tg_hops=$((tg_hops + 1))',
  'done',
  'if [ -n "$tg_ours" ]; then tg_found="$tg_found $tg_p"; else tg_susp="$tg_susp $tg_p"; fi',
  'done',
  '}',
  // The only exit 0: a process whose environ could not be read and that may be ours is named with its command line and the reap fails.
  'tg_verdict() {',
  'tg_report=',
  'for tg_p in $tg_susp; do tg_live "$tg_p" || continue; tg_cmd=$(tr "\\0" " " < "/proc/$tg_p/cmdline" 2>/dev/null); tg_report="$tg_report $tg_p (${tg_cmd:-command line unreadable})"; done',
  '[ -n "$tg_report" ] || exit 0',
  'echo "the reap could not read the environment of a process that may be of this run, so it cannot say none is left:$tg_report" >&2',
  'exit 1',
  '}',
  'tg_kidset=',
  'tg_owned() {',
  '  tg_at owned-scan',
  '  echo scan',
  '  tg_found=',
  '  if [ -r /proc/self/environ ]; then',
  'if [ "$tg_light" != 1 ]; then',
  'set -- /proc/[0-9]*/environ',
  'if [ -n "$tg_skip" ]; then tg_n=$#; while [ "$tg_n" -gt 0 ]; do tg_n=$((tg_n - 1)); tg_x=${1#/proc/}; case " $tg_skip " in *" ${tg_x%/environ} "*) ;; *) set -- "$@" "$1" ;; esac; shift; done; fi',
  'tg_try=0; tg_rc=128; tg_rcs=',
  'while [ "$tg_rc" -ge 128 ] && [ "$tg_try" -lt 10 ]; do tg_out=$(grep -lzxF -e "$tg_needle" "$@" 2>/dev/null); tg_rc=$?; tg_rcs="$tg_rcs $tg_rc"; tg_try=$((tg_try + 1)); done',
  // When the one grep over everything is killed on every attempt, the list is narrowed by halves, each half read by a grep in a short-lived subshell, so a process whose environ read ends its reader costs that reader only and this shell never reads an environ. A path whose grep is still killed is read once by cat in its own subshell, and one that cat cannot read either is unreadable: it is named in tg_skip, left out of later scans, and judged by tg_judge.
  'if [ "$tg_rc" -ge 128 ]; then',
  'tg_out_all=; tg_nok=0; tg_nbad=0; tg_giveup=; tg_leafok=0; tg_catmode=',
  'tg_killed "$@"',
  '[ -z "$tg_giveup" ] || { echo "the owned-process scan lost its reader on $tg_nbad processes" >&2; exit 1; }',
  '[ "$tg_nok" -gt 0 ] || { echo "the owned-process scan was killed ten times in a row and no /proc environ could be read (exit statuses:$tg_rcs)" >&2; exit 1; }',
  'tg_out=$tg_out_all',
  'fi',
  'for tg_f in $tg_out; do tg_f=${tg_f#/proc/}; tg_found="$tg_found ${tg_f%/environ}"; done',
  'fi',
  '[ -z "$tg_skip" ] || tg_judge',
  '  else',
  '    tg_found="$tg_found $(tg_ps_env)"',
  '  fi',
  // The real listing is taken by the first scan that has seen an owned process, and again by a light scan (no token grep) while an owned process is still alive or the seed set changed since the last listing: a child its parent forked after the first listing is found only by listing again. A light scan whose seeds are all gone and unchanged since the last listing skips it, and the full scans keep to the token scan, since the listing reads the whole process table and cost seconds per pass on a loaded host. The first scan after the KILL always lists once (tg_postkill): a child created after the last pre-kill listing by a seed that was only signalled has no readable token, and the dead seeds make the signature and liveness tests skip the listing that would name it.
  '  tg_sig=" $tg_found $tg_all "; tg_need=1',
  '  if [ -n "$tg_listed" ]; then',
  '    tg_need=',
  '    if [ "$tg_light" = 1 ]; then',
  '      [ "$tg_sig" = "$tg_lastsig" ] || tg_need=1',
  '      for tg_p in $tg_all; do [ -z "$tg_need" ] || break; tg_live "$tg_p" && tg_need=1; done',
  '    fi',
  '    [ -z "$tg_postkill" ] || tg_need=1',
  '  fi',
  '  [ -z "$tg_need" ] || { tg_kin; tg_postkill=; tg_lastsig=$tg_sig; [ -z "$tg_found$tg_all" ] || tg_listed=1; }',
  '}',
  'tg_all=',
  'for tg_round in 1 2 3 4 5; do',
  '  tg_light=; [ "$tg_round" -gt 1 ] && tg_light=1',
  '  tg_owned',
  // A full scan can list nothing while a live process exists: reading a forking process's environment came back empty with no error in 1 of 32 scans under load, so an empty first scan is repeated up to two more times, and the first scan that lists a process is taken as the answer.
  '  tg_again=0',
  '  while [ -z "$tg_found" ] && [ -z "$tg_all" ] && [ "$tg_again" -lt 2 ]; do tg_again=$((tg_again + 1)); tg_owned; done',
  '  tg_new=',
  '  for tg_p in $tg_found; do case " $tg_all " in *" $tg_p "*) ;; *) tg_new="$tg_new $tg_p" ;; esac; done',
  '  [ -z "$tg_new" ] && break',
  '  kill -STOP $tg_new 2>/dev/null',
  '  tg_all="$tg_all$tg_new"',
  'done',
  '[ -z "$tg_all" ] || { kill -KILL $tg_all ${tg_kidset:=$(tg_kids $tg_all)}; kill -CONT $tg_all $tg_kidset; tg_postkill=1; } 2>/dev/null',
  'tg_all="$tg_all$tg_kidset"',
  // dash and other shells without $SECONDS count seconds from the clock instead, so every bound below still advances there.
  'if [ -n "$BASH_VERSION" ]; then tg_clock() { tg_t=$SECONDS; }; else tg_clock() { tg_t=$(date +%s); }; fi',
  'tg_at kill-wait',
  'tg_clock; tg_start=$tg_t',
  'tg_begin=$tg_t',
  'tg_forced=',
  'tg_clean=0',
  'tg_rounds=0',
  'tg_lastkill=$tg_t',
  'while tg_clock; [ $((tg_t - tg_begin)) -lt 300 ]; do',
  '  tg_left=',
  '  for tg_p in $tg_all; do tg_live "$tg_p" && tg_left="$tg_left $tg_p"; done',
  '  if [ -z "$tg_left" ]; then',
  '    tg_light=; [ "$tg_clean" -eq 0 ] && tg_light=1',
  '    tg_owned; tg_late=',
  '    for tg_p in $tg_found; do case " $tg_all " in *" $tg_p "*) ;; *) tg_live "$tg_p" && tg_late="$tg_late $tg_p" ;; esac; done',
  '    if [ -z "$tg_late" ]; then tg_clean=$((tg_clean + 1)); [ "$tg_clean" -ge 2 ] && tg_verdict; continue; fi',
  '    tg_clean=0; tg_rounds=$((tg_rounds + 1)); tg_start=$tg_t; tg_forced=',
  '    [ "$tg_rounds" -le 20 ] || { echo "owned processes kept appearing after SIGKILL:$tg_late" >&2; exit 1; }',
  '    kill -STOP $tg_late 2>/dev/null; kill -KILL $tg_late 2>/dev/null; kill -CONT $tg_late 2>/dev/null',
  '    tg_all="$tg_all$tg_late"',
  '    continue',
  '  fi',
  '  tg_clean=0',
  '  [ $((tg_t - tg_start)) -lt 10 ] || break',
  '  if [ -z "$tg_forced" ] && [ $((tg_t - tg_start)) -ge 2 ]; then',
  '    tg_forced=1',
  '    case $OSTYPE in msys* | cygwin*) tg_fout=$(/usr/bin/kill -f -KILL $tg_left 2>&1) ;; *) kill -KILL $tg_left 2>/dev/null ;; esac',
  '  fi',
  '  if [ $((tg_t - tg_lastkill)) -ge 1 ]; then tg_lastkill=$tg_t; { kill -KILL $tg_left; kill -CONT $tg_left; } 2>/dev/null; fi',
  '  tg_tick',
  'done',
  'tg_why=',
  'for tg_p in $tg_left; do tg_live "$tg_p" || continue; tg_st=; read -r tg_st 2>/dev/null < "/proc/$tg_p/stat"; tg_st=${tg_st##*) }; tg_w=; read -r tg_w 2>/dev/null < "/proc/$tg_p/winpid"; tg_why="$tg_why $tg_p (state ${tg_st%% *}, winpid ${tg_w:-none})"; done',
  '[ -z "$tg_why" ] && tg_verdict',
  'echo "still running after SIGKILL:$tg_why${tg_fout:+; kill -f said: $tg_fout}" >&2',
  'exit 1',
].join('\n')

/** A synchronous run that waits on events instead of a clock: the shell runs in a worker that counts every chunk it prints, and this thread wakes each tick to look at that count and at `killWhen`. It gives up only after `quietTicks` ticks in which the count did not move, so a slow machine stretches a run without failing it and a run that stopped advancing still ends; a tick delayed by a stall counts as one. */
const RUN_WORKER = `
const { workerData } = require('node:worker_threads')
const { spawn } = require('node:child_process')
const { sh, args, env, flags, port } = workerData
let stdout = ''
let stderr = ''
const child = spawn(sh, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
const bump = () => { Atomics.add(flags, 1, 1) }
child.stdout.setEncoding('utf8')
child.stderr.setEncoding('utf8')
child.stdout.on('data', (chunk) => { stdout += chunk; bump() })
child.stderr.on('data', (chunk) => { stderr += chunk; bump() })
port.on('message', () => { child.kill() })
let sent = false
const finish = (message) => {
  if (sent) return
  sent = true
  clearInterval(settle)
  port.postMessage(message)
  Atomics.store(flags, 0, 1)
  Atomics.notify(flags, 0)
}
let exited = false
let exitStatus = null
let exitSignal = null
let idleTicks = 0
let lastLength = -1
// A shell that exited while a grandchild still holds its output never closes its streams, so 'close' never comes: once its output has been quiet for two ticks after the exit, the run is over and is reported as held.
const settle = setInterval(() => {
  if (!exited) return
  const length = stdout.length + stderr.length
  idleTicks = length === lastLength ? idleTicks + 1 : 0
  lastLength = length
  if (idleTicks >= 2) finish({ status: exitStatus, signal: exitSignal, stdout, stderr, held: true })
}, 50)
child.once('error', (err) => finish({ status: null, signal: null, stdout, stderr, error: String(err && err.message) }))
child.once('exit', (status, signal) => { exited = true; exitStatus = status; exitSignal = signal })
child.once('close', (status, signal) => finish({ status, signal, stdout, stderr }))
`
const RUN_TICK_MS = 50

interface WorkerRun {
  status: number | null
  signal: string | null
  stdout: string
  stderr: string
  error?: Error | undefined
  /** The shell exited but its streams never closed, so a process it started still holds the output: that process may be running and must be reaped. */
  held?: boolean
  /** The run was ended by the caller's own silence or deadline bound, so its end is a verdict about the run and not a death of the shell. */
  ended?: boolean
}

function runInWorker(sh: string, args: string[], env: NodeJS.ProcessEnv, opts: { quietTicks?: number; killWhen?: () => boolean; deadlineMs?: number }): WorkerRun {
  const flags = new Int32Array(new SharedArrayBuffer(8))
  const { port1, port2 } = new MessageChannel()
  const worker = new Worker(RUN_WORKER, { eval: true, workerData: { sh, args, env, flags, port: port2 }, transferList: [port2] })
  let quiet = 0
  let last = 0
  let ended = ''
  let killed = false
  try {
    while (Atomics.wait(flags, 0, 0, RUN_TICK_MS) === 'timed-out') {
      const seen = Atomics.load(flags, 1)
      quiet = seen === last ? quiet + 1 : 0
      last = seen
      if (ended === '' && opts.killWhen?.() === true) ended = 'ended once the event it waited for happened'
      if (ended === '' && opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) ended = 'ETIMEDOUT: ran past its deadline and was ended'
      if (ended === '' && opts.quietTicks !== undefined && quiet >= opts.quietTicks) ended = `printed nothing for ${String(Math.round((opts.quietTicks * RUN_TICK_MS) / 1000))} s and was ended`
      if (ended !== '' && !killed) {
        killed = true
        port1.postMessage('kill')
      }
    }
    const got = receiveMessageOnPort(port1)?.message as (Omit<WorkerRun, 'error'> & { error?: string }) | undefined
    if (got === undefined) return { status: null, signal: null, stdout: '', stderr: 'the worker ended without a result', error: new Error('no result') }
    return { ...got, error: got.error === undefined ? undefined : new Error(got.error), stderr: ended === '' ? got.stderr : `${got.stderr}\n${ended}`.trim(), ended: ended !== '' }
  } finally {
    port1.close()
    void worker.terminate()
  }
}

/** Runs a liveness probe script in a POSIX shell: true for status 0 (alive), false for status 1 (gone). Any other answer, such as a null status from a probe that hit its timeout, throws, so an unanswered probe never reads as a process that exited. */
export function probeAlive(sh: string, script: string): boolean {
  const res = spawnSync(sh, ['-c', script], { windowsHide: true, timeout: 30_000 })
  if (res.status === 0) return true
  if (res.status === 1) return false
  throw new Error(`liveness probe gave no answer: status ${String(res.status)}, signal ${String(res.signal)}${res.error ? `, ${res.error.message}` : ''}`)
}

const runStarts = new Map<string, number>()

/** Records when the run owning `token` began (epoch ms), so a reap can tell a process that started before it, which cannot carry the token, from one it could not read. Without a note the reap uses the start of this process, which no run of it predates. */
export function noteRunStart(token: string, startedMs: number = Date.now()): void {
  runStarts.set(token, startedMs)
}

/** Kill whatever a failed run left behind, returning why that failed or null when nothing of the run survives. A reap that prints nothing for sixty seconds has stopped advancing and is ended. */
export function reapOwned(sh: string, token: string, script: string = REAP_SCRIPT, quietTicks: number = 60_000 / RUN_TICK_MS): string | null {
  // The script travels in the environment, not in the -c argument, which MSYS cuts at about 8 KB. It names its step in this file, so a reap that fails, or is ended for silence, says where it stood.
  const stepFile = path.join(os.tmpdir(), `tg-reap-step-${token}`)
  const since = Math.floor((runStarts.get(token) ?? Date.now() - process.uptime() * 1000) / 1000)
  const runOnce = (): { res: WorkerRun; step: string } => {
    const res = runInWorker(sh, ['-c', 'eval "$TG_REAP_BODY"'], { ...process.env, TG_REAP_BODY: script, TG_REAP_TOKEN: token, TG_REAP_SINCE: String(since), TG_REAP_STEP: stepFile.replace(/\\/g, '/') }, { quietTicks })
    let step: string
    try {
      step = fs.readFileSync(stepFile, 'utf8').trim()
    } catch {
      step = ''
    } finally {
      fs.rmSync(stepFile, { force: true })
    }
    return { res, step }
  }
  const describe = (run: { res: WorkerRun; step: string }): string => `${spawnFailure(run.res)}; it was on step: ${run.step === '' ? 'none (it had not written a step)' : run.step}`
  const failed = (res: WorkerRun): boolean => Boolean(res.error || res.signal || res.status !== 0)
  const first = runOnce()
  if (!failed(first.res)) return null
  // A shell that died (a signal, or a status that is a multiple of 256) gave no verdict. The reap only finds and ends processes carrying this token, so a second run is safe, and it is the only one made: a verdict (an exit of 1 with the script's own text, a silence or deadline bound, a spawn error) is never repeated.
  if (first.res.error || first.res.ended || (signalFromStatus(first.res.status) === '' && !first.res.signal)) return describe(first)
  const second = runOnce()
  if (!failed(second.res)) return null
  return `the reap shell died without a verdict and was repeated once with the same token: first run: ${describe(first)}; second run: ${describe(second)}`
}


/** Each command run by a POSIX shell, its `token-goat` calls decoded. A command that ends its chunk's subshell keeps what it printed as its run, and the chunk mates after it run again in a later pass. Git Bash drops a carriage return from the text it evaluates, quoted or not, so on Windows no quoting carries one: callers compare without it there. */
export function shRunAll(sh: string, commands: readonly string[], opts: { timeoutMs?: number; killWhen?: () => boolean; reap?: (sh: string, token: string) => string | null } = {}): ShellRun[] {
  // The cleanup of a failed run is a process-table scan; a caller whose row does not test that scan hands in its own, so the row does not pay a scan that took tens of seconds under load.
  const reap = opts.reap ?? reapOwned
  const runs: (ShellRun | undefined)[] = new Array<ShellRun | undefined>(commands.length)
  let pending = commands.map((_, i) => i)
  while (pending.length > 0) {
    const token = `${process.pid}-${randomBytes(8).toString('hex')}`
    const env: NodeJS.ProcessEnv = { ...process.env, TG_N: String(pending.length), TG_CHUNK: String(SH_CHUNK), TG_BUDGET_S: String(Math.ceil((opts.timeoutMs ?? 120_000) / 1000) + SH_BUDGET_SLACK_S), [OWNER_VAR]: token }
    pending.forEach((ci, j) => {
      env[`TG_CMD_${j}`] = commands[ci]
    })
    noteRunStart(token)
    const res = opts.killWhen === undefined ? spawnSync(sh, ['-c', SH_SCRIPT], { encoding: 'utf8', env, windowsHide: true, timeout: opts.timeoutMs ?? 120_000 }) : runInWorker(sh, ['-c', SH_SCRIPT], env, { killWhen: opts.killWhen, quietTicks: 60_000 / RUN_TICK_MS, deadlineMs: Date.now() + (opts.timeoutMs ?? 120_000) })
    // A timeout kills the outer shell only, orphaning the chunk subshell and anything a command started under it.
    const held = 'held' in res && res.held === true
    const reapedAfterRun = Boolean(res.error || res.signal || (res.status !== null && res.status !== 0) || held)
    let reapFailure = reapedAfterRun ? reap(sh, token) : null
    const fields = (res.stdout ?? '').split('\0')
    const rerun: number[] = []
    let chunkEnd = Math.min(SH_CHUNK, pending.length)
    let next = 0
    let cur: ShellRun = { calls: [], stray: [] }
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!
      const argc = /^C(\d+)$/.exec(f)
      const end = /^E(\d+)$/.exec(f)
      if (argc !== null) {
        const n = Number(argc[1])
        cur.calls.push(fields.slice(i + 1, i + 1 + n))
        i += n
      } else if (end !== null && Number(end[1]) === next && next < chunkEnd) {
        runs[pending[next]!] = cur
        next++
        cur = { calls: [], stray: [] }
      } else if (f === 'X' && next <= chunkEnd) {
        if (next < chunkEnd) {
          runs[pending[next]!] = cur
          rerun.push(...pending.slice(next + 1, chunkEnd))
        }
        next = chunkEnd
        chunkEnd = Math.min(chunkEnd + SH_CHUNK, pending.length)
        cur = { calls: [], stray: [] }
      } else if (f !== '') cur.stray.push(f)
    }
    // A run already reaped above is not scanned a second time: under load each scan of the process table took tens of seconds, and the repeat doubled a killed run's time.
    if (next < pending.length && !reapedAfterRun) reapFailure = reap(sh, token)
    const cleanup = reapFailure === null ? '' : `; cleanup after the kill failed: ${reapFailure}`
    if (next < pending.length) {
      const ran = runs.filter((r) => r !== undefined).length
      throw new Error(`shell ran ${ran} of ${commands.length} commands: ${spawnFailure(res)}${cleanup}`)
    }
    if (cleanup !== '') throw new Error(`shell ran every command but was killed: ${spawnFailure(res)}${cleanup}`)
    pending = rerun
  }
  return runs as ShellRun[]
}

/** Each command run by PowerShell through Invoke-Expression, its `token-goat` calls decoded. */
export function powershellRunAll(exe: string, commands: readonly string[]): ShellRun[] {
  const script = [
    'function token-goat { $j = ConvertTo-Json -InputObject @($args | ForEach-Object { [string]$_ }) -Compress; [Console]::Out.WriteLine("CALL:" + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($j))) }',
    '$all = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TG_CMDS)))',
    `foreach ($c in $all) { try { Invoke-Expression ([string]$c) } catch { }; [Console]::Out.WriteLine('${END}') }`,
  ].join('\n')
  const res = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, TG_CMDS: Buffer.from(JSON.stringify(commands), 'utf8').toString('base64') }, timeout: 120_000, windowsHide: true })
  const decode = (payload: string): string[] => JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as string[]
  return splitRuns(res.stdout ?? '', decode, commands.length, spawnFailure(res))
}

/** The argv of the one `token-goat` call `command` made; throws when it made none or several, or printed anything else. */
function onlyCall(run: ShellRun, command: string): string[] {
  if (run.calls.length !== 1 || run.stray.length > 0) throw new Error(`expected one token-goat call from ${command}, got ${JSON.stringify(run)}`)
  return run.calls[0]!
}

/** The argv a POSIX shell hands the `token-goat` function when it runs `command`. */
export function shArgv(sh: string, command: string): string[] {
  return onlyCall(shRunAll(sh, [command])[0]!, command)
}

/** The argv PowerShell hands the `token-goat` function when it runs `command`. */
export function powershellArgv(exe: string, command: string): string[] {
  return onlyCall(powershellRunAll(exe, [command])[0]!, command)
}

/** The argv `command` means when its quotes are read literally, which is how quotedArg writes them: it escapes nothing, so `'…'` and `"…"` each hold their body as is. */
export function literalArgv(command: string): string[] {
  const args: string[] = []
  let cur: string | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === ' ') {
      if (cur !== null) args.push(cur)
      cur = null
      continue
    }
    if (c === "'" || c === '"') {
      const close = command.indexOf(c, i + 1)
      if (close === -1) throw new Error(`unclosed ${c} in ${command}`)
      cur = (cur ?? '') + command.slice(i + 1, close)
      i = close
      continue
    }
    cur = (cur ?? '') + c
  }
  if (cur !== null) args.push(cur)
  return args.slice(1)
}
