#!/usr/bin/env bash
# Sourced by run-all-checks.sh. The hard stop: the pre-push hook ends every leg still running at HARD_STOP_S seconds on its $SECONDS clock (HOOK_LIMIT_S is the hook's limit; both come from scripts/prepush-budget.mjs). Each stopped suite leg gets a notice that says what it did not finish and records those files as owed in owed-<leg>.txt beside the failed-store; a stopped lint, typecheck, secret scan or Windows suite fails the push, and so does a suite leg the stop kept from starting. PREPUSH_FULL=1 starts no watchdog. Needs ROOT_DIR, LOG_DIR, FAILED_STORE and PIDS from the caller; defines kill_tree, which the test suite sources. Bash 3.2 compatible: no associative arrays and no wait -n here (tests/guards/lefthook_scripts_run_on_bash_3_2.test.ts).

# The cleanup process (prepush-reaper.sh) does every kill. It is started once, outlives the hook only while a registered leg is alive, and ends each leg's whole tree on a request or when the hook is gone; the hook only registers pids and sends requests. REAP_GRACE_S is how long after the hook exits it may keep ending legs.
REAP_GRACE_S=30
# PREPUSH_REAP_GRACE_S lowers the grace (the tests set a few seconds): a whole number from 1 to 29 is honoured; an unset, invalid or larger value keeps 30.
if [[ "${PREPUSH_REAP_GRACE_S:-}" =~ ^[1-9][0-9]?$ ]] && (( PREPUSH_REAP_GRACE_S < REAP_GRACE_S )); then REAP_GRACE_S=$PREPUSH_REAP_GRACE_S; fi
# The default hard stop in seconds; scripts/prepush-budget.mjs derives the same value (HARD_STOP_DEFAULT_S) and a test fails if the two differ.
HARD_STOP_DEFAULT_S=540
REAP_DIR=""
REAP_PID=""
REAP_BORN=0
REAP_RECORD=""
# The directory is cut off the path with parameter expansion: a dirname process is a fork and an exec on every source of this file (0.3 to 1.5 s each on a Windows host), and the hook sources it twice.
if [[ "${BASH_SOURCE[0]}" == */* ]]; then CAP_SELF_DIR="$(cd "${BASH_SOURCE[0]%/*}" && pwd)"; else CAP_SELF_DIR="$(pwd)"; fi
# The identity helpers (proc_id, proc_is_same) are shared with prepush-reaper.sh.
source "$CAP_SELF_DIR/prepush-proc.sh"
CAP_BOUNDED_N=0
CAP_STEP_N=0

# True when process $1 is alive and, where a Windows pid $2 is recorded, /proc still reports that winpid for it: an unreadable winpid is not the process.
cap_proc_is() {
  # (b) selects only a stale-record clear or a notice's wording: a false alive keeps a record or words a notice as running, and cannot extend life past the absolute deadline.
  kill -0 "$1" 2>/dev/null || return 1
  [[ -n "${2:-}" ]] || return 0
  local cur=""
  if [[ -r "/proc/$1/winpid" ]]; then read -r cur <"/proc/$1/winpid" 2>/dev/null || cur=""; fi
  [[ -n "$cur" && "$cur" == "$2" ]]
}

# True when the last cleanup process named in the record is still running.
cap_record_live() {
  local l f p="" w=""
  while IFS= read -r l; do
    case "$l" in
      "reaper: pid="*)
        f=${l#reaper: pid=}
        p=${f%% *}
        f=${l#*winpid=}
        w=${f%% *}
        ;;
    esac
  done <"$REAP_RECORD"
  [[ -n "$p" ]] && cap_proc_is "$p" "$w"
}

# True when this platform exposes process start times in /proc; macOS has none, where identity is liveness, as cap_proc_is already judges winpid-less pids.
cap_identity_known() {
  [[ -r "/proc/$$/stat" ]]
}
# True while pid $1 still has start $2, where "*" marks a host without /proc start times and so only liveness; the one identity test for every cap signal.
cap_same() {
  if [[ "$2" == "*" ]]; then kill -0 "$1" 2>/dev/null; else proc_is_same "$1" "$2"; fi
}
# True while cleanup process $1 runs; Z is a fork before its exec, so up only within CAP_SETTLE_S of launch.
cap_reaper_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  proc_id "$1"
  [[ "$ST" != X ]] || return 1
  # process_alive.ts counts Z dead; a bash fork reads Z until exec, so Z is up only in the settle window.
  [[ "$ST" != Z ]] || (( SECONDS - REAP_BORN < CAP_SETTLE_S ))
}

# Seconds on the hook clock a pending pid is trusted by liveness before its start time is anchored.
CAP_SETTLE_S=5
# Records pid $1 in the registry so a later signal can prove the pid is still that process: $2 is an explicit start time to record; without it the pid is recorded pending and cap_leg_is reads its start time once CAP_SETTLE_S has passed; without /proc it is recorded liveness-only.
cap_record_start() {
  local pid=$1 ss=${2-}
  [[ -n "$REAP_DIR" ]] || return 0
  if [[ -n "$ss" ]]; then
    { printf '%s %s\n' "$pid" "$ss" >>"$REAP_DIR/starts"; } 2>/dev/null || true
    return 0
  fi
  if ! cap_identity_known; then
    { printf '%s *\n' "$pid" >>"$REAP_DIR/starts"; } 2>/dev/null || true
    return 0
  fi
  proc_id "$pid"
  [[ -n "$SS" ]] || return 0
  { printf '%s pending %s\n' "$pid" "$SECONDS" >>"$REAP_DIR/starts"; } 2>/dev/null || true
}

# True while pid $1 is the process recorded for it: a pending pid is trusted by liveness for CAP_SETTLE_S seconds after its launch, then anchored to the start time it has settled on, and every later check is cap_same.
cap_leg_is() {
  local pid=$1 p s t want="" since=0
  [[ -n "$REAP_DIR" && -r "$REAP_DIR/starts" ]] || return 1
  while read -r p s t; do
    if [[ "$p" == "$pid" ]]; then want=$s; since=${t:-0}; fi
  done <"$REAP_DIR/starts"
  [[ -n "$want" ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  if [[ "$want" == pending ]]; then
    if (( SECONDS - since < CAP_SETTLE_S )); then return 0; fi
    proc_id "$pid"
    [[ -n "$SS" ]] || return 1
    { printf '%s %s\n' "$pid" "$SS" >>"$REAP_DIR/starts"; } 2>/dev/null || true
    want=$SS
  fi
  cap_same "$pid" "$want"
}

# The one signal path for a registered pid: sends signal $1 to pid $2 only while cap_leg_is still proves it is that process.
cap_signal() {
  cap_leg_is "$2" || return 0
  kill "-$1" "$2" 2>/dev/null || true
}

# Keeps in REAP_STEP the last start-up step the cleanup process wrote; builtins only, and a directory already removed leaves the last one read.
cap_reaper_step() {
  local l
  while read -r l; do REAP_STEP=$l; done 2>/dev/null <"$REAP_DIR/steps" || true
}

# Writes what the hook is about to wait on into REAP_DIR/at, builtins only; the cleanup process copies it to its record when the hook is gone or the life limit passes, so a hook that hangs leaves the name of the wait.
cap_at() {
  [[ -n "$REAP_DIR" ]] || return 0
  { printf '%ss %s\n' "$SECONDS" "$*" >"$REAP_DIR/at"; } 2>/dev/null || true
}

# Launches one cleanup process into REAP_DIR ($1 empty, or 1 for REAP_NO_FIFO=1) and waits until it says it is up, is gone, the hard stop passes, or (with no hard stop, PREPUSH_FULL=1) CAP_UP_TURNS turns (default 25) have gone by. The first start ($1 empty) is given CAP_FIRST_START_S seconds (default 60) of a run with a hard stop: one that stalls without ending would otherwise use the whole stop and leave the second start no time. Returns 0 once up. Otherwise it sets REAP_FAIL_MSG and returns 1, leaving the process for cap_reaper_end.
cap_reaper_launch() {
  local life=0 stop_at="" until_at="" turns=0
  REAP_STEP=""
  if [[ "${PREPUSH_FULL:-0}" != "1" ]]; then life=$(( ${HOOK_LIMIT_S:-600} + REAP_GRACE_S )); fi
  REAP_NO_FIFO="$1" "$BASH" "$CAP_SELF_DIR/prepush-reaper.sh" "$$" "$REAP_DIR" "$REAP_RECORD" "$life" "$REAP_GRACE_S" "$CAP_KILL_WIN_S" </dev/null >/dev/null 2>&1 9<&- &
  REAP_PID=$!
  cap_record_start "$REAP_PID"
  disown "$REAP_PID" 2>/dev/null || true
  if [[ "${PREPUSH_FULL:-0}" != "1" ]]; then
    stop_at=$HARD_STOP_DEFAULT_S
    if [[ "${PREPUSH_HARD_STOP_S:-}" =~ ^[0-9]{1,4}$ ]] && (( 10#$PREPUSH_HARD_STOP_S > 0 && 10#$PREPUSH_HARD_STOP_S < stop_at )); then stop_at=$((10#$PREPUSH_HARD_STOP_S)); fi
    until_at=$stop_at
    if [[ -z "$1" ]] && (( SECONDS + ${CAP_FIRST_START_S:-60} < stop_at )); then until_at=$((SECONDS + ${CAP_FIRST_START_S:-60})); fi
  fi
  # Judged by liveness and the up file, not the start time: a late-settling anchor reads a live pid as gone.
  # A normal run is bounded by the clock alone; the turn count bounds only a run with no hard stop (PREPUSH_FULL=1), where nothing else would end the wait.
  while [[ ! -e "$REAP_DIR/up" ]] && cap_reaper_alive "$REAP_PID" && { [[ -z "$until_at" ]] || (( SECONDS < until_at )); } && { [[ -n "$until_at" ]] || (( turns < ${CAP_UP_TURNS:-25} )); }; do cap_tick; cap_reaper_step; turns=$((turns + 1)); done
  cap_reaper_step
  if [[ -e "$REAP_DIR/up" ]]; then return 0; fi
  # Budget wording only once the hard stop has passed; before it, elapsed seconds and last state say why.
  if ! cap_reaper_alive "$REAP_PID"; then
    REAP_FAIL_MSG="pre-push: the cleanup process exited before it started (elapsed ${SECONDS}s, last state ${ST:-unknown}), so the push fails rather than run legs nothing would end"
  elif [[ -n "$stop_at" ]] && (( SECONDS >= stop_at )); then
    REAP_FAIL_MSG="pre-push: the cleanup process was not up by the ${stop_at}s hard-stop budget (elapsed ${SECONDS}s, last state ${ST:-unknown}), so the push fails rather than run legs nothing would end"
  else
    REAP_FAIL_MSG="pre-push: the cleanup process was not up after ${SECONDS}s (last state ${ST:-unknown}), so the push fails rather than run legs nothing would end"
  fi
  REAP_FAIL_MSG="$REAP_FAIL_MSG (last step: ${REAP_STEP:-no step})"
  return 1
}

# Reads the process table once into MAP_P (pid), MAP_PP (parent) and MAP_SS (start): one pass of /proc with builtins only, so a host that cannot fork still gets it, or one ps call where there is no /proc.
cap_proc_map() {
  local d out p st pp rest root=${PROC_ROOT:-/proc}
  MAP_P=()
  MAP_PP=()
  MAP_SS=()
  if [[ -d "$root/$$" ]]; then
    for d in "$root"/[0-9]*; do
      p=${d##*/}
      proc_id "$p"
      [[ -n "$SS" ]] || continue
      MAP_P+=("$p")
      MAP_PP+=("$PP")
      MAP_SS+=("$SS")
    done
    return 0
  fi
  out=$("${PS_BIN:-ps}" -A -o pid= -o stat= -o ppid= -o lstart= 2>/dev/null) || return 0
  while read -r p st pp rest; do
    [[ -n "$rest" ]] || continue
    set -- $rest
    MAP_P+=("$p")
    MAP_PP+=("$pp")
    MAP_SS+=("$*")
  done <<<"$out"
}

# Adds to REAP_KIDS every process under pid $1 as "pid start", walked in memory over one read of the process table; a pid is listed once, so a reused pid closing a loop ends the walk, and this shell's own pid never.
cap_reaper_tree() {
  local i k=0 q seen=" $1 $$ "
  q=("$1")
  cap_proc_map
  while (( k < ${#q[@]} )); do
    for (( i = 0; i < ${#MAP_P[@]}; i++ )); do
      [[ "${MAP_PP[i]}" == "${q[k]}" && "$seen" != *" ${MAP_P[i]} "* ]] || continue
      seen="$seen${MAP_P[i]} "
      q+=("${MAP_P[i]}")
      REAP_KIDS+=("${MAP_P[i]} ${MAP_SS[i]}")
    done
    k=$((k + 1))
  done
}

# Sets REAP_START to the start time that proves pid $1 is the cleanup process: the recorded one, or, while the entry holds none, the pid's own start if this shell is its parent, which a stranger reusing the pid is not. Fails when neither holds.
cap_reaper_identity() {
  local p s t want=""
  if [[ -r "$REAP_DIR/starts" ]]; then
    while read -r p s t; do
      if [[ "$p" == "$1" ]]; then want=$s; fi
    done <"$REAP_DIR/starts"
  fi
  if [[ -n "$want" && "$want" != pending && "$want" != "*" ]]; then
    REAP_START=$want
    proc_is_same "$1" "$want"
    return
  fi
  proc_id "$1"
  REAP_START=$SS
  [[ "$PP" == "$$" && -n "$SS" && "$ST" != Z && "$ST" != X ]]
}

# Ends the cleanup process cap_reaper_launch started, only while its start time proves it is still that process: TERM each tick until it is gone, KILL after CAP_KILL_WIN_S, then KILL what it left under it, listed first because a dead parent takes the link with it, each checked again just before. Without that proof it ends nothing and says so.
cap_reaper_end() {
  local n=0 k
  REAP_KIDS=()
  cap_reaper_alive "$REAP_PID" || return 0
  if ! cap_reaper_identity "$REAP_PID"; then echo "pre-push: cannot prove pid $REAP_PID is the cleanup process, so nothing under it is ended"; return 0; fi
  cap_reaper_tree "$REAP_PID"
  while proc_is_same "$REAP_PID" "$REAP_START"; do
    if (( n >= CAP_KILL_WIN_S )); then kill -KILL "$REAP_PID" 2>/dev/null || true; break; fi
    kill -TERM "$REAP_PID" 2>/dev/null || true
    cap_tick
    n=$((n + 1))
  done
  for k in ${REAP_KIDS[@]+"${REAP_KIDS[@]}"}; do
    if proc_is_same "${k%% *}" "${k#* }"; then kill -KILL "${k%% *}" 2>/dev/null || true; fi
  done
}

# Starts the cleanup process and waits for it to say it is up or to be gone, never for a fixed count of ticks (bounded by the hard stop, HARD_STOP_DEFAULT_S or the lower PREPUSH_HARD_STOP_S, and the first of two starts by CAP_FIRST_START_S; under PREPUSH_FULL=1 by CAP_UP_TURNS turns alone, so an alive cleanup process that never says it is up cannot hold that run); without it nothing would end a leg, so the push fails. Names the pids an earlier cleanup process could not end, then clears that record. Idempotent. A run with no hard stop (PREPUSH_FULL=1) gives it no life limit of its own.
cap_reaper_start() {
  [[ -z "$REAP_DIR" ]] || return 0
  local base store l left=""
  base="${TMP_BASE:-${TMPDIR:-/tmp}}"
  store="$base"
  if [[ -n "${FAILED_STORE:-}" ]]; then store="${FAILED_STORE%/*}"; fi
  [[ -d "$store" ]] || mkdir -p -- "$store" 2>/dev/null || true
  REAP_RECORD="$store/reaper-last.txt"
  # A record whose cleanup process is still alive belongs to a push running now: it is neither reported nor deleted, and this run's cleanup process appends to it.
  if [[ -r "$REAP_RECORD" ]] && ! cap_record_live; then
    while IFS= read -r l; do
      case "$l" in "left running: "*) left+=" ${l#left running: }" ;; esac
    done <"$REAP_RECORD"
    if [[ -n "$left" ]]; then echo "pre-push: an earlier push's cleanup process could not end these processes (pid:$left); they may still be running, see $REAP_RECORD"; fi
    rm -f -- "$REAP_RECORD"
  fi
  REAP_DIR="$(mktemp -d "$base/tg-reap.XXXXXX")" || { echo "pre-push: cannot make the cleanup process's directory, so the push fails rather than run legs nothing would end"; exit 1; }
  : >"$REAP_DIR/pids"
  : >"$REAP_DIR/requests"
  REAP_BORN=$SECONDS
  if cap_reaper_launch ""; then return 0; fi
  # The first start is not up: end it, then start exactly one more cleanup process in a fresh directory, without the tick fifo that may have stalled.
  cap_reaper_end
  rm -rf -- "$REAP_DIR" 2>/dev/null || true
  echo "pre-push: the cleanup process did not come up; starting it once more without its tick fifo (last step: ${REAP_STEP:-no step})"
  REAP_DIR="$(mktemp -d "$base/tg-reap.XXXXXX")" || { echo "pre-push: cannot make the cleanup process's directory, so the push fails rather than run legs nothing would end"; exit 1; }
  : >"$REAP_DIR/pids"
  : >"$REAP_DIR/requests"
  REAP_BORN=$SECONDS
  if cap_reaper_launch 1; then return 0; fi
  cap_reaper_end
  echo "$REAP_FAIL_MSG"
  exit 1
}

# Tells the cleanup process about a leg, right after it starts; builtins only. $1: the leg's pid.
cap_register() {
  cap_reaper_start
  cap_record_start "$1"
  { printf '%s\n' "$1" >>"$REAP_DIR/pids"; } 2>/dev/null || true
}

# Registers the process a step's command runs in, from that process and before the command starts, as "<pid> <pid of the step's shell>": a step shell killed before the cleanup process reads the process table takes the parent link with it, and nothing else names what it leaves. Starts nothing once the hook is gone, since the cleanup process may have read its last registration. It delays the command, and a step that misses the wait's first check costs a whole tick, so Git Bash reads its pid off the directory /proc/self leads to and its parent's from ppid (0.2 ms; a stat read there takes about 14 ms). Linux reads both from one stat line, where the command name is bash, so no space shifts the fields. macOS forks ps.
cap_register_step() {
  local self="" top="" from=$PWD
  if [[ -r /proc/self/ppid ]] && cd -P /proc/self; then
    self=${PWD##*/}
    read -r top <ppid 2>/dev/null || top=""
    cd "$from" || exit 1
  elif [[ -r "${PROC_ROOT:-/proc}/self/stat" ]]; then
    read -r self _ _ top _ <"${PROC_ROOT:-/proc}/self/stat" 2>/dev/null || self=""
  else
    read -r self top <<<"$(exec sh -c 'exec ps -o pid= -o ppid= -p "$PPID"' 2>/dev/null)" || self=""
  fi
  if [[ -n "$self" ]]; then { printf '%s %s\n' "$self" "$top" >>"$REAP_DIR/pids"; } 2>/dev/null || true; fi
  kill -0 "$$" 2>/dev/null || exit 1
}

# True while pid $1 is a running job of this shell, so the pid cannot have been reused. An empty pid would match the empty list of a shell with no job, so only a number is looked up.
cap_job_is() {
  case "${1:-}" in '' | *[!0-9]*) return 1 ;; esac
  case $'\n'"$(jobs -pr)"$'\n' in
    *$'\n'"$1"$'\n'*) return 0 ;;
  esac
  return 1
}

# True while pid $1 is ours: cap_leg_is matches its start time, or it is a running job of this shell.
cap_owned_is() { cap_leg_is "$1" || cap_job_is "$1"; }

# Asks the cleanup process to end the trees of the given pids; "all" asks for every registered leg. It reads requests once a second.
cap_request_kill() {
  [[ -n "$REAP_DIR" ]] || return 0
  local p
  for p in "$@"; do
    if [[ "$p" == all ]] || cap_owned_is "$p"; then { printf 'kill %s\n' "$p" >>"$REAP_DIR/requests"; } 2>/dev/null || true; fi
  done
}

# Printed as the hook exits: a registered leg still alive is now the cleanup process's to end, and the next push reports any it could not.
cap_reaper_notice() {
  [[ -n "$REAP_DIR" && -r "$REAP_DIR/pids" ]] || return 0
  local p list="" up_p="" up_w=""
  while read -r p _; do
    [[ -n "$p" ]] || continue
    if cap_leg_is "$p"; then list+=" $p"; fi
  done <"$REAP_DIR/pids"
  [[ -n "$list" ]] || return 0
  if [[ -r "$REAP_DIR/up" ]]; then read -r up_p up_w <"$REAP_DIR/up" 2>/dev/null || true; fi
  if [[ -n "$up_p" && "$up_p" == "$REAP_PID" ]] && cap_proc_is "$up_p" "$up_w"; then
    echo "pre-push: still ending after the hook exits (pid:$list); the cleanup process ends them within ${REAP_GRACE_S}s and records any it cannot end in $REAP_RECORD. CI runs the full suite on pushes to main and on pull requests."
  else
    echo "pre-push: still running after the hook exits (pid:$list), and the cleanup process is not running, so nothing will end them; end them by hand, see $REAP_RECORD. CI runs the full suite on pushes to main and on pull requests."
  fi
}

# Reads HARD_STOP_S, HOOK_LIMIT_S, HARD_STOP_SRC, POST_STOP_S, TERM_WAIT_S and STOP_CLEANUP_S once, before any leg starts. A budget module that cannot be read fails the hook, since a run with no stop would be uncapped.
cap_read_limits() {
  local out f p t=0 ok=1
  f="${TMPDIR:-/tmp}/tg-limits.$$.$RANDOM$RANDOM"
  # The read starts before the cleanup process does, so the node start and the cleanup process's start-up overlap instead of following each other; the pid joins PIDS at once (the exit trap ends it on every path) and is registered once the cleanup process is up.
  node "$ROOT_DIR/scripts/prepush-budget.mjs" hard-stop >"$f" 9<&- &
  p=$!
  PIDS+=("$p")
  cap_reaper_start
  cap_register "$p"
  # No watchdog exists yet, so this one read is cut off at 20 s (a node start is seconds on a loaded host); the exit trap ends a node that is still running.
  # (b) the 20-tick cap is this wait's absolute deadline, so a false alive cannot extend life past it.
  while kill -0 "$p" 2>/dev/null && (( t < 20 )); do cap_tick; t=$((t + 1)); done
  # (b) only selects the failure branch: a false alive fails the push closed without waiting, so it cannot extend life past the absolute deadline.
  if kill -0 "$p" 2>/dev/null; then ok=0; elif ! wait "$p"; then ok=0; fi
  out=""
  if [[ "$ok" -eq 1 ]]; then out="$(<"$f")"; fi
  rm -f -- "$f"
  if [[ "$ok" -eq 0 ]]; then
    echo "pre-push: cannot read the hard stop from scripts/prepush-budget.mjs, so the push fails unchecked"
    exit 1
  fi
  read -r HARD_STOP_S HOOK_LIMIT_S POST_STOP_S TERM_WAIT_S STOP_CLEANUP_S HARD_STOP_SRC <<<"$out"
}

# One second on the hook's clock with no fork: a timed read on a fifo that is never written. A fork per second (sleep 1) lags each stop by a whole tick plus the fork's start-up, which reached 7 s on this host under load. The fifo opens once per shell (fd 9), so a subshell inherits it.
cap_tick_open() {
  [[ -z "${CAP_TICK_OPEN:-}" ]] || return 0
  local fifo
  # A name built from the shell's own pid and two random numbers, not mktemp -u: that is a process start for a name only this shell uses once and removes at once.
  fifo="${TMPDIR:-/tmp}/tg-tick.$$.$RANDOM$RANDOM"
  mkfifo "$fifo"
  exec 9<>"$fifo"
  rm -f -- "$fifo"
  CAP_TICK_OPEN=1
}

cap_tick() {
  local rc=0
  cap_tick_open
  read -r -t 1 -u 9 _ 2>/dev/null || rc=$?
  # A read that returns at once (no fifo, a closed descriptor) would spin the caller's loop until the hard stop, so any status but a timeout (above 128) sleeps the second instead.
  if (( rc <= 128 )); then sleep 1 </dev/null 9<&- 2>/dev/null || true; fi
}

# Sends TERM to one leg's process and waits up to TERM_WAIT_S seconds on the hook's clock for it to exit, so a leg whose own trap ends a Linux-side tree (wsl-test.sh) can do it; the caller then ends the whole tree with kill_tree. $1: the leg's pid.
cap_term_wait() {
  local pid=$1 deadline
  cap_signal TERM "$pid"
  deadline=$((SECONDS + TERM_WAIT_S))
  # After a stop the wait also ends at the tail deadline, so the exit trap cannot run past it.
  if [[ -n "$CAP_TAIL_CLOSE" ]] && (( CAP_TAIL_CLOSE < deadline )); then deadline=$CAP_TAIL_CLOSE; fi
  # (b) bounded by the deadline above: a false alive cannot extend life past the absolute deadline.
  while kill -0 "$pid" 2>/dev/null && (( SECONDS < deadline )); do cap_tick; done
}

# Runs as a child of the hook. It ticks until the stop time, then writes the stop time to the flag file and exits, which is the event wait_legs sees. It exits at once when the hook pid is gone. $1: the hook's pid, $2: the stop in seconds, $3: the flag file.
cap_watch() {
  local hook=$1 stop=$2 flag=$3 hook_start=""
  proc_id "$hook"
  hook_start=$SS
  trap 'exit 0' TERM INT
  # USR1 is the stop as an event for a test: the flag is written as the clock would, then the watchdog exits.
  trap 'printf "%s\n" "$SECONDS" >"$flag"; exit 0' USR1
  while (( SECONDS < stop )); do
    cap_tick
    # (b) an unreadable hook start falls back to liveness: a false alive cannot extend life past the absolute deadline (the stop), and a gone hook writes the stop flag first (fail closed).
    if [[ -n "$hook_start" ]]; then proc_is_same "$hook" "$hook_start" || exit 0; else kill -0 "$hook" 2>/dev/null || { printf '%s\n' "$SECONDS" >"$flag"; exit 0; }; fi
  done
  printf '%s\n' "$SECONDS" >"$flag"
}

# Starts the watchdog and adds it to PIDS so cleanup ends it; wait_legs calls this again after an early death.
cap_watch_start() {
  cap_watch "$$" "$HARD_STOP_S" "$HARD_FLAG" &
  HARD_PID=$!
  PIDS+=("$HARD_PID")
  # The watchdog's pid for a test: USR1 makes it write the flag (the stop); a TERM exits without it (an early death).
  printf '%s\n' "$HARD_PID" >"$LOG_DIR/hard-stop.pid"
}

# Starts the watchdog and adds it to PIDS, so cleanup ends it on every exit path. PREPUSH_FULL=1 starts none: that run is uncapped by request.
cap_start() {
  HARD_FLAG="$LOG_DIR/hard-stop.flag"
  HARD_PID=""
  if [[ "${PREPUSH_FULL:-0}" == "1" ]]; then
    echo "pre-push: PREPUSH_FULL=1, so this run has no hard stop"
    return 0
  fi
  echo "pre-push: hard stop at ${HARD_STOP_S}s (pre-push limit ${HOOK_LIMIT_S}s; $HARD_STOP_SRC)"
  # Opened here so the watchdog subshell inherits the fifo and its first tick forks nothing.
  cap_tick_open
  cap_watch_start
}

# End the whole process tree under one background job. Git Bash pids map to Windows pids through /proc/<pid>/winpid, and taskkill /T takes the node children with them; elsewhere walk the children with pgrep.
kill_tree() {
  cap_leg_is "$1" || return 0
  if cap_identity_known; then proc_id "$1"; kill_tree_walk "$1" "$SS"; else kill_tree_walk "$1" "*"; fi
}
# The walk under a root that cap_leg_is has just proved: each pid, its winpid and its children are signaled only while cap_same still holds the start recorded for it.
kill_tree_walk() {
  local pid=$1 start=$2 child cs
  cap_same "$pid" "$start" || return 0
  if [[ -r "/proc/$pid/winpid" ]]; then
    # winpid_checked reads it with a builtin and re-proves the start after the read, so a pid reused under the read is never signaled.
    if winpid_checked "$pid" "$start"; then taskkill //T //F //PID "$W" &>/dev/null || true; fi
  else
    for child in $(pgrep -P "$pid" 2>/dev/null || true); do
      cs="*"
      if cap_identity_known; then proc_id "$child"; cs=$SS; fi
      kill_tree_walk "$child" "$cs"
    done
    if cap_same "$pid" "$start"; then kill -KILL "$pid" 2>/dev/null || true; fi
  fi
}

# Exit status of cap_run_stoppable when the hard stop ended the command.
CAP_STOP_RC=125

# Runs a foreground step (the test selection, the green filter) in the background, so the hard stop can end it. $1: directory to run in, $2: file that receives its stdout, $3...: the command. Returns the command's status, or CAP_STOP_RC when the stop ended it with its whole tree. Polls the flag once a second and waits on the child's own pid, so a step that runs past the stop is cut at the stop, not at the next leg wait. The clock is read too, CAP_KILL_WIN_S past the stop: the exit trap has ended the watchdog by then and the log cleanup removes the flag's directory, so there the flag never comes.
cap_run_stoppable() {
  local dir=$1 out=$2 p rc=0 done late=""
  shift 2
  # The subshell writes $done when the step exits, so the wait ends on that event. A pid left behind by the exited step can be reused, and an identity check alone then reads the reuser as the step still running until the hard stop.
  # Started before the fork, so the step's own registration has a directory to go to. Joined by && throughout: bash then execs the command in the registered process, where a ; makes it fork an unregistered child.
  cap_reaper_start
  # The marker lives beside the registry, not beside $out: a step that removes the log directory would remove a marker kept there and leave the wait to the identity check alone. Each call has its own name, so no earlier marker ends this wait: a number whose marker is already there (a step run in a subshell leaves the count behind) is passed over, with builtins only, since an rm is a process that can stall outside every limit.
  CAP_STEP_N=$((CAP_STEP_N + 1))
  while [[ -e "$REAP_DIR/end.$CAP_STEP_N" ]]; do CAP_STEP_N=$((CAP_STEP_N + 1)); done
  done="$REAP_DIR/end.$CAP_STEP_N"
  cap_at "step: $*"
  ( s=0; (cap_register_step && cd "$dir" && "$@") >"$out" 2>/dev/null || s=$?; : >"$done"; exit "$s" ) 9<&- &
  p=$!
  PIDS+=("$p")
  cap_register "$p"
  # Identity-checked, not a bare probe: PREPUSH_FULL=1 has no stop, so a reused pid would hold this loop without bound. A step killed before it writes $done is still ended by that check.
  while [[ ! -e "$done" ]] && cap_owned_is "$p"; do
    if [[ "${PREPUSH_FULL:-0}" != 1 && -n "${HARD_STOP_S:-}" ]] && (( SECONDS >= HARD_STOP_S + CAP_KILL_WIN_S )); then
      late=1
      # Written for the watchdog that did not, so the hook fails the push as after any stop; a flag whose directory is gone stays unwritten.
      if [[ -n "$HARD_FLAG" && ! -e "$HARD_FLAG" ]]; then { printf '%s\n' "$SECONDS" >"$HARD_FLAG"; } 2>/dev/null || true; fi
    fi
    if [[ -n "$late" ]] || [[ -n "$HARD_FLAG" && -e "$HARD_FLAG" ]]; then
      # The trees are ended and polled for 2 s, not waited on: a hung taskkill must not hold the hook.
      cap_kill_all "$((SECONDS + 2))" "$p"
      # Reaped only when gone: a wait on a step the cut kill left alive would hold the hook for the step's whole run; the exit trap ends it.
      # (b) reaps only a pid already gone: a false alive is left unwaited and cannot extend life past the absolute deadline.
      if ! kill -0 "$p" 2>/dev/null; then wait "$p" 2>/dev/null || true; fi
      return "$CAP_STOP_RC"
    fi
    cap_tick
  done
  wait "$p" || rc=$?
  return "$rc"
}

# The one deadline of everything after the stop, on the hook's clock: set when the stop is handled, to the post-stop allowance, the TERM wait and the cleanup room from the budget constants. The TERM wait and the reap are bounded by their own limits within it; work that forks (the notices, the owed record, the outcome records) starts only while it is open, runs under cap_run_by_deadline, and otherwise says in one builtin line what it skipped. Ending the legs is never skipped. Empty before a stop.
# The tail is carved into three deadlines (S = the hard stop, at most 540; END = S + post-stop + TERM_WAIT_S + STOP_CLEANUP_S - CAP_TICK_S, at most 589, and post-stop is 560 - S by default or lower): CAP_TAIL_CLOSE = END - 2*CAP_KILL_WIN_S ends the TERM wait and every fork (cap_bounded forks nothing after it), CAP_KILL_END = END - CAP_KILL_WIN_S ends the stop path's kill poll, and CAP_TAIL_END ends the exit trap's kill poll, so the kill polls own the last 2*CAP_KILL_WIN_S seconds, 5 s each, which a 2-3 s taskkill fits; the one run in flight at CAP_TAIL_CLOSE is ended with a 2 s poll (end <= CLOSE + 2 < CAP_KILL_END). A poll tests its deadline once a tick, so it ends under one tick (CAP_TICK_S) past it: the tick is reserved inside the budget (STOP_CLEANUP_S is 20 s, END counts 19 of them), so the hook ends before 589 + 1 = 590 s and, with the 10 s STARTUP_RESERVE_S, before 600 s for every PREPUSH_HARD_STOP_S and PREPUSH_POST_STOP_S.
CAP_KILL_WIN_S=5
CAP_TICK_S=1
CAP_TAIL_CLOSE=""
CAP_KILL_END=""
CAP_TAIL_END=""
cap_tail_open_now() {
  local base=$SECONDS
  # Anchored to the hard stop, not to when it was handled, so watchdog lag counts against the tail; a stop fired before its time (a test) anchors to now.
  if (( HARD_STOP_S < base )); then base=$HARD_STOP_S; fi
  CAP_TAIL_END=$((base + POST_STOP_S + TERM_WAIT_S + STOP_CLEANUP_S - CAP_TICK_S))
  CAP_KILL_END=$((CAP_TAIL_END - CAP_KILL_WIN_S))
  CAP_TAIL_CLOSE=$((CAP_TAIL_END - 2 * CAP_KILL_WIN_S))
}

# Asks the cleanup process to end the trees of the given pids (the hook does no kill of its own) and polls until every one is gone or $1 seconds on the hook's clock pass; a pid gone is reaped, one still alive then is left to the cleanup process and said so. $1: deadline (SECONDS value), the rest: pids.
cap_kill_all() {
  local until_s=$1 p alive
  shift
  (( $# > 0 )) || return 0
  cap_request_kill "$@"
  while :; do
    alive=""
    for p in "$@"; do
      # (b) alive only if cap_owned_is proves it; elif reaps a gone pid; no false alive outlives the deadline.
      if cap_owned_is "$p"; then alive+=" $p"; elif ! kill -0 "$p" 2>/dev/null; then wait "$p" 2>/dev/null || true; fi
    done
    [[ -n "$alive" ]] || return 0
    if (( SECONDS >= until_s )); then
      echo "pre-push: ending the process trees did not finish in time (pids:$alive); they were not waited on, and the cleanup process keeps ending them"
      return 0
    fi
    cap_tick
  done
}

# Waits for one already-ended leg to be gone, polling the pid until it is, the watchdog flag appears, or $2 seconds pass. A leg still alive then stays in PIDS, which the exit trap ends. $1: pid, $2: seconds.
cap_reap_wait() {
  local pid=$1 until_s=$(( SECONDS + $2 ))
  # (b) bounded by until_s and the stop flag: a false alive cannot extend life past the absolute deadline.
  while kill -0 "$pid" 2>/dev/null && (( SECONDS < until_s )) && [[ ! -e "${HARD_FLAG:-}" ]]; do cap_tick; done
  # (b) only decides whether the leg stays in PIDS for the exit trap: a false alive stays there, and the wait above is bounded by until_s, so it cannot extend life past the absolute deadline.
  if kill -0 "$pid" 2>/dev/null; then return 0; fi
  wait "$pid" 2>/dev/null || true
}

# True when the tail deadline has not passed (or no stop has happened, so there is none).
cap_tail_left() {
  [[ -z "$CAP_TAIL_CLOSE" ]] || (( SECONDS < CAP_TAIL_CLOSE ))
}

# Like cap_run_stoppable, but ended at the tail deadline instead of the stop flag. $1: file that receives its stdout, $2...: the command. Returns its status, or 124 when the deadline ended it with its whole tree.
cap_run_by_deadline() {
  local out=$1 p rc=0
  shift
  cap_at "step by the tail deadline: $*"
  "$@" >"$out" 2>/dev/null 9<&- &
  p=$!
  PIDS+=("$p")
  cap_register "$p"
  # Identity-checked, not a bare probe: before any stop there is no tail close, so a reused pid would hold this loop without bound.
  while cap_owned_is "$p"; do
    if ! cap_tail_left; then
      # The trees are ended and polled for 2 s, not waited on: a hung taskkill must not hold the hook.
      cap_kill_all "$((SECONDS + 2))" "$p"
      # Reaped only when gone: a wait on a fork the cut kill left alive would hold the hook for the fork's whole run; the exit trap ends it.
      # (b) reaps only a pid already gone: a false alive is left unwaited and cannot extend life past the absolute deadline.
      if ! kill -0 "$p" 2>/dev/null; then wait "$p" 2>/dev/null || true; fi
      return 124
    fi
    cap_tick
  done
  wait "$p" || rc=$?
  return "$rc"
}

# Runs bookkeeping that forks so it can always be ended: before a stop under cap_run_stoppable (the watchdog flag ends it), after one under cap_run_by_deadline (the tail deadline ends it). Its output is replayed with builtins when it finishes. A command a limit ended is said so. Always returns 0.
cap_bounded() {
  local rc=0 l out
  CAP_BOUNDED_N=$((CAP_BOUNDED_N + 1))
  out="$LOG_DIR/bounded.$CAP_BOUNDED_N.out"
  # Past the tail close nothing forks, so no call site after it reaches cap_kill_all.
  if ! cap_tail_left; then echo "pre-push: no time left after the hard stop, so '$1' was skipped"; return 0; fi
  # A passing push removes LOG_DIR before its exit trap runs: a redirect into it would fail, and the command would never start.
  if [[ ! -d "$LOG_DIR" ]]; then cap_reaper_start; out="$REAP_DIR/bounded.$CAP_BOUNDED_N.out"; fi
  if [[ -z "$CAP_TAIL_END" ]]; then
    cap_run_stoppable "$ROOT_DIR" "$out" "$@" || rc=$?
  else
    cap_run_by_deadline "$out" "$@" || rc=$?
  fi
  if [[ -r "$out" ]]; then while IFS= read -r l; do echo "$l"; done <"$out"; fi
  if [[ "$rc" -eq 124 || "$rc" -eq "$CAP_STOP_RC" ]]; then echo "pre-push: the hard stop left no time for '$1', so it was ended before it finished"; fi
  return 0
}

# Sets CAP_STOP_AT to the second at which the watchdog fired, as it wrote the flag (builtins only, no subshell). Notices report this, not the moment they print: ending a tree takes taskkill time after the stop.
cap_stop_time() {
  CAP_STOP_AT=$SECONDS
  if [[ -r "$HARD_FLAG" ]]; then read -r CAP_STOP_AT <"$HARD_FLAG" || CAP_STOP_AT=$SECONDS; fi
}

# $1: leg (win or wsl). Printed when the hard stop passed while the leg was being planned: the leg does not start, so the push fails, and its files are not recorded as owed, since it was never given a final list.
cap_planning_stopped() {
  cap_stop_time
  echo "pre-push: the $1 leg did not start, because the ${HARD_STOP_S}s hard stop passed while it was being planned (${CAP_STOP_AT}s); none of its files ran, so the push fails, and they are not recorded as owed."
}

# A leg that finished on its own clears the owed list an earlier stop left: its own run has now covered those files or reported them.
cap_clear_owed() {
  rm -f -- "$(dirname "$FAILED_STORE")/owed-$1.txt"
}

# The notice when the tail deadline left no time to work out the unfinished files: builtins only. It names every file the leg was given, which of them did not finish is not known here, and nothing is recorded as owed. $1: leg, $2: elapsed seconds, $3: the leg's file list.
cap_suite_notice_late() {
  local leg=$1 elapsed=$2 plan=$3 why=${4:-there was no time left to work out which of its test files did not finish} f k=0
  echo "pre-push: stopped the $leg leg after ${elapsed}s at the ${HARD_STOP_S}s hard stop (the pre-push limit is ${HOOK_LIMIT_S}s). It was given these test files; ${why}, so none is recorded as owed; the list is every file it was given, and CI runs the full suite on pushes to main and on pull requests:"
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    k=$((k + 1))
    if (( k <= 25 )); then echo "  $f"; fi
  done <"$plan"
  if (( k > 25 )); then echo "  ... and $((k - 25)) more in $plan"; fi
}

# $1: leg (win or wsl), $2: the leg's log name (tests or wsl-test), $3: elapsed seconds at the stop. Prints the notice for a suite leg and writes its owed list when the leg had a file list.
cap_suite_notice() {
  local leg=$1 name=$2 elapsed=$3 plan out rc=0 first n owed_path body f k=0
  plan="$LOG_DIR/focus-$leg.txt"
  if [[ ! -e "$plan" ]]; then
    echo "pre-push: stopped the $leg leg after ${elapsed}s at the ${HARD_STOP_S}s hard stop (the pre-push limit is ${HOOK_LIMIT_S}s). It ran the whole suite with no file list, so the files it did not reach are not known; CI runs the full suite on pushes to main and on pull requests."
    return 0
  fi
  if ! cap_tail_left; then cap_suite_notice_late "$leg" "$elapsed" "$plan"; return 0; fi
  cap_run_by_deadline "$LOG_DIR/owed-$leg.out" node "$ROOT_DIR/scripts/prepush-failed.mjs" owed "$FAILED_STORE" "$leg" "$plan" "$LOG_DIR/$name.log" || rc=$?
  if [[ "$rc" -eq 124 ]]; then cap_suite_notice_late "$leg" "$elapsed" "$plan"; return 0; fi
  out=""
  if [[ -r "$LOG_DIR/owed-$leg.out" ]]; then out="$(<"$LOG_DIR/owed-$leg.out")"; fi
  first="${out%%$'\n'*}"
  n="${first%%$'\t'*}"
  owed_path="${first#*$'\t'}"
  body=""
  if [[ "$out" == *$'\n'* ]]; then body="${out#*$'\n'}"; fi
  if [[ ! "$n" =~ ^[0-9]+$ ]]; then
    cap_suite_notice_late "$leg" "$elapsed" "$plan" "the tool that works out which of its test files did not finish printed no file count"
    return 0
  fi
  if [[ "$rc" -ne 0 ]]; then
    echo "pre-push: stopped the $leg leg after ${elapsed}s: it was still running at the ${HARD_STOP_S}s hard stop (the pre-push limit is ${HOOK_LIMIT_S}s). $n test file(s) did not finish; the files owed could not be recorded; CI runs the full suite on pushes to main and on pull requests."
    return 0
  fi
  echo "pre-push: stopped the $leg leg after ${elapsed}s: it was still running at the ${HARD_STOP_S}s hard stop (the pre-push limit is ${HOOK_LIMIT_S}s). $n test file(s) did not finish and are recorded in $owed_path; CI runs the full suite on pushes to main and on pull requests:"
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    k=$((k + 1))
    if (( k <= 25 )); then echo "  $f"; fi
  done <<<"$body"
  if (( n > 25 )); then echo "  ... and $((n - 25)) more in $owed_path"; fi
}

# $1: elapsed seconds at the stop; the rest: the log names of the legs the stop ended. Prints one notice for each of them, each saying what that leg did not finish.
cap_report_stop() {
  local elapsed=$1 name
  shift
  for name in "$@"; do
    case "$name" in
      typecheck) echo "pre-push: typecheck was still running at the ${HARD_STOP_S}s hard stop (${elapsed}s); the push fails because it was not verified." ;;
      ts-checks) echo "pre-push: lint was still running at the ${HARD_STOP_S}s hard stop (${elapsed}s); the push fails because it was not verified." ;;
      secrets) echo "pre-push: secrets was still running at the ${HARD_STOP_S}s hard stop (${elapsed}s); the push fails because it was not verified." ;;
      tests) cap_suite_notice win tests "$elapsed" ;;
      wsl-test) cap_suite_notice wsl wsl-test "$elapsed" ;;
    esac
  done
}

# The WSL leg follows the Windows leg; when the hard stop has already passed it is not started, and this says so. Its files are not recorded as owed, since no selection ran for it.
cap_wsl_not_started() {
  echo "pre-push: the wsl-test leg did not start, because the ${HARD_STOP_S}s hard stop had already passed; none of its files ran, so the push fails, and they are not recorded as owed."
}
