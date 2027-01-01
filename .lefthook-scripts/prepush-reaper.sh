#!/usr/bin/env bash
# The pre-push cleanup process: started once by prepush-cap.sh (cap_reaper_start), it outlives the hook only as long as a leg does, and ends every leg tree the hook registered. usage: prepush-reaper.sh <hook pid> <reap dir> <record file> <life limit in seconds, 0 for none> <grace seconds> <kill window seconds>. The hook appends leg pids to <reap dir>/pids and kill requests ("kill <pid>" or "kill all") to <reap dir>/requests; this process reads both on every 1 s tick. It ends a tree with taskkill (cut at the kill window), then ends what is left directly, descendants of a leg included: they are found on every tick while a leg is alive, since taskkill /T leaves an msys child behind and an orphan has lost its parent link. When the hook is gone it ends everything once and exits when nothing is left or the grace has passed; the record file names each pid it ended and each it could not ("left running: <pid>"). Bash 3.2 compatible (tests/guards/lefthook_scripts_run_on_bash_3_2.test.ts).

OWNER=${1:-}
DIR=${2:-}
# The start-up step now entered, for the hook to name if this process never comes up. Builtins only, since a fork is the suspected stall; a failed write is ignored.
trace_step() { [[ -z "$DIR" ]] || { printf '%s\n' "$1" >>"$DIR/steps"; } 2>/dev/null || true; }
trace_step start
RECORD=${3:-}
LIFE=${4:-0}
GRACE=${5:-30}
WIN=${6:-5}
case "$OWNER$LIFE$GRACE$WIN" in '' | *[!0-9]*) exit 2 ;; esac
[[ -n "$DIR" && -d "$DIR" && -n "$RECORD" ]] || exit 2
# The shared identity helpers sit beside this file; the directory is read before the cd below moves away from it.
REAP_SELF_DIR=.
[[ "${BASH_SOURCE[0]}" == */* ]] && REAP_SELF_DIR=${BASH_SOURCE[0]%/*}
trace_step source
source "$REAP_SELF_DIR/prepush-proc.sh"
# Ruling 47: with neither /proc nor ps no pid can be proven, so this process refuses to start and signals nothing.
trace_step identity
proc_identity_source || { echo "prepush-reaper: neither /proc nor ps is available, so no process identity can be proven; refusing to start" >&2; exit 1; }
# The hook's directory may be removed under a test or a push; nothing here holds one as its working directory.
trace_step cd
cd / || exit 2
trap '' INT HUP

# Known processes: the registered legs (top = own pid), their descendants (top = the leg's pid), and this process's own taskkill jobs (job = 1). A gone entry stays gone.
K_PID=()
K_START=()
# Tick of each entry's last identity proof: an exec on the next tick is the same process (see exec_continues).
K_SEEN=()
# Parent pid at each entry's anchor: an exec keeps it, so a reused pid under another parent is refused.
K_PPID=()
K_BORN=()
K_TOP=()
K_JOB=()
K_GONE=()
K_N=0
# Ticks of the one-second loop so far, read against K_BORN (the tick that registered each entry).
TICKS=0
# Ticks a zombie read may last after an entry registers (a fork in progress); past it, Z is gone.
SETTLE_TICKS=5
PIDS_SEEN=0
REQ_SEEN=0
TK_JOBS=" "
OWNER_START=""
GONE_AT=""
GONE_ENDED=""
DID_ALL=""
# The work after the hook is gone stops one second short of the grace, so the exit stamp (taken after builtin work and a tick that may run long) is still within GRACE of the gone stamp.
GRACE_WORK=$(( GRACE > 1 ? GRACE - 1 : 0 ))
FINISHED=""
SEL=" "
PENDING=0
F=""
W=""
TICK_FAILS=0
WD_PID=""
WD_START=""
ST=""
SS=""
# The life limit the watchdog and the absolute deadline use: 0 means none, capped at one hour, never unbounded.
MAX_LIFE_S=3600
EFF_LIFE=$(( LIFE > 0 ? LIFE : MAX_LIFE_S ))
# Bound in seconds on the watchdog's taskkill, so a hung taskkill is cut there.
WD_TASKKILL_S=10
# Absolute deadline on this process's SECONDS clock: life limit, grace, kill window and 5 s of slack, checked by backstop in every loop.
START=$SECONDS
DEADLINE=$(( START + EFF_LIFE + GRACE + WIN + 5 ))

rec() { printf '%s\n' "$*" >>"$RECORD" 2>/dev/null || true; }

# One second with no fork: a timed read on a fifo that is never written and that no child inherits (every child starts with 9<&-). Only a timeout (status above 128) means a second passed: a read that returns at once (a closed or broken descriptor, an EOF) would make the loop spin on one core, so any other status sleeps the second instead.
tick_open() {
  local fifo="$DIR/tick"
  # REAP_NO_FIFO=1 opens nothing: the tick is the sleep alone, so a stalled mkfifo cannot hold the start.
  [[ "${REAP_NO_FIFO:-}" != 1 ]] || return 0
  mkfifo "$fifo" 2>/dev/null || return 1
  exec 9<>"$fifo" || return 1
  rm -f -- "$fifo"
}
tick() {
  local rc=0
  backstop
  if [[ "${REAP_NO_FIFO:-}" != 1 ]]; then read -r -t 1 -u 9 _ 2>/dev/null || rc=$?; fi
  if (( rc > 128 )); then
    TICK_FAILS=0
  elif sleep 1 </dev/null 9<&- 2>/dev/null; then
    TICK_FAILS=0
  else
    # A timed read that returns at once and a sleep that cannot run would spin: five such ticks in a row end this process.
    TICK_FAILS=$((TICK_FAILS + 1))
    (( TICK_FAILS < 5 )) || exit 1
  fi
  # Counted once per tick: an entry is anchored only on a later tick than the one that registered it.
  TICKS=$((TICKS + 1))
  backstop
}

# The reaper's own bounds, checked inside every loop and not only at the top of the main one: a pass that never reaches the main loop's life and grace tests (a stuck or runaway inner loop) must still end this process. The bound is the life limit plus the grace and the kill window plus slack, or, once the hook is gone, the grace plus the kill window plus slack from the stamp of its death.
backstop() {
  [[ -z "$FINISHED" && -n "$START" ]] || return 0
  (( SECONDS < DEADLINE )) || backstop_exit
  if [[ -n "$GONE_AT" ]]; then
    (( SECONDS - GONE_AT < GRACE + WIN + 5 )) || { rec "backstop: the grace did not end this process"; backstop_exit; }
  elif (( LIFE > 0 )); then
    (( SECONDS - START < LIFE + GRACE + WIN + 5 )) || backstop_exit
  fi
}
# In a subshell (BASH_SUBSHELL, set on bash 3.0 and later) its exit alone would leave the loop that called backstop running, so the copy's pid gets TERM first (its trap exits).
backstop_exit() {
  if (( BASH_SUBSHELL > 0 )); then kill -TERM "$$" 2>/dev/null || true; fi
  exit 0
}

# msys exec keeps pid: same process if proven last tick, not Z/X, and its parent is the same or has exited.

# limit: pid reused in one tick by an exited parent's orphan reads as exec; revisit-when: stranger re-anchors.
exec_continues() {
  local parent_gone=""
  if [[ -n "${3:-}" ]]; then
    proc_id "$3"
    [[ -z "$SS" || "$ST" == Z || "$ST" == X ]] && parent_gone=1
  fi
  proc_id "$1"
  [[ -n "$SS" && "$ST" != Z && "$ST" != X && -n "${2:-}" && -n "${3:-}" ]] || return 1
  (( $2 >= TICKS - 1 )) || return 1
  [[ "$PP" == "$3" || -n "$parent_gone" ]]
}
# A fork's start time changes at exec, so an entry anchors on a later tick; Z before SETTLE_TICKS is a fork.
ent_alive() {
  local i=$1
  backstop
  [[ -z "${K_GONE[$i]}" ]] || return 1
  if [[ -z "${K_START[$i]}" ]]; then
    proc_id "${K_PID[$i]}"
    if [[ -n "$SS" && "$ST" != Z && "$ST" != X ]]; then
      K_UNK[$i]=""
      if (( TICKS > ${K_BORN[$i]} )); then K_START[$i]=$SS; K_PPID[$i]=$PP; K_SEEN[$i]=$TICKS; rec "anchored: ${K_PID[$i]}"; fi
      return 0
    fi
    if [[ "$ST" == Z ]] && (( TICKS - ${K_BORN[$i]} < SETTLE_TICKS )); then return 0; fi
    if ent_unknown "$i"; then return 0; fi
    K_GONE[$i]=1
    return 1
  fi
  if proc_is_same "${K_PID[$i]}" "${K_START[$i]}"; then K_SEEN[$i]=$TICKS; K_UNK[$i]=""; return 0; fi
  if exec_continues "${K_PID[$i]}" "${K_SEEN[$i]:-}" "${K_PPID[$i]:-}"; then K_START[$i]=$SS; K_SEEN[$i]=$TICKS; K_UNK[$i]=""; rec "reanchored: ${K_PID[$i]}"; return 0; fi
  proc_id "${K_PID[$i]}"
  if ent_unknown "$i"; then return 0; fi
  # Refused, never signaled: a live process this entry cannot prove is its own; the refusal is recorded.
  if [[ -n "$SS" && "$ST" != Z && "$ST" != X ]]; then rec "refused-reanchor: ${K_PID[$i]}"; fi
  K_GONE[$i]=1
  return 1
}

# An identity that cannot be read while the pid still exists is unknown, not gone: a failed read is no proof of death. Pending for SETTLE_TICKS past its first unknown tick, then named once with the reason. Nothing is signaled on it (Ruling 48).
# Callers read the identity just before (proc_id sets ST and SS).
ent_unknown() {
  local i=$1
  if [[ -n "$SS" || "$ST" == X ]] || ! pid_exists "${K_PID[$i]}"; then K_UNK[$i]=""; return 1; fi
  [[ -n "${K_UNK[$i]}" ]] || K_UNK[$i]=$TICKS
  [[ "${K_UNK[$i]}" == named ]] && return 0
  if (( TICKS - ${K_UNK[$i]} < SETTLE_TICKS )); then return 0; fi
  name_unreadable "$i"
  return 0
}
# Records an unreadable entry once: the reason, then the left-running line the caller's record reads.
name_unreadable() {
  K_UNK[$1]=named
  rec "identity unreadable: ${K_PID[$1]}"
  rec "left running: ${K_PID[$1]}"
}
# Ruling 48: an entry is signaled only once its start time is recorded; an entry still in the tick that registered it has an unknown identity (its pid may be reused or not yet exec'd) and is left alone, since liveness proves nothing.
# K_UNK is set while this tick cannot read the identity: an unproven entry is not ours.
ent_ours() {
  ent_alive "$1" && [[ -n "${K_START[$1]}" && -z "${K_UNK[$1]}" ]]
}

# Sets F to the index of the live entry for pid $1.
find_known() {
  local i
  F=""
  for (( i = 0; i < K_N; i++ )); do
    if [[ "${K_PID[$i]}" == "$1" ]] && ent_alive "$i"; then F=$i; return 0; fi
  done
  return 1
}

# $1: pid, $2: the leg it belongs to, $3: 1 for this process's own taskkill job. The start time is read later, in ent_alive, never here: the pid may still be a forked child that has not exec'd.
add_known() {
  if find_known "$1"; then return 0; fi
  K_PID[$K_N]=$1
  K_START[$K_N]=""
  K_SEEN[$K_N]=""
  K_PPID[$K_N]=""
  K_BORN[$K_N]=$TICKS
  K_TOP[$K_N]=$2
  K_JOB[$K_N]=${3:-}
  K_GONE[$K_N]=""
  K_N=$((K_N + 1))
  if [[ "$1" != "$2" && -z "${3:-}" ]]; then rec "tracking: $1 under leg $2"; fi
}

root_alive() {
  local i
  for (( i = 0; i < K_N; i++ )); do
    if [[ "${K_PID[$i]}" == "$1" && "${K_TOP[$i]}" == "$1" ]]; then
      ent_alive "$i"
      return
    fi
  done
  return 1
}

# Reads the legs the hook registered since the last tick. A line is "<pid>" for a leg, or "<pid> <leg pid>" for the process a step's command runs in (cap_register_step): it is ended with that leg, and is known even when the leg died before a scan saw its children. A pid is a number above 1; a line still being written has no newline yet and is read on the next tick.
sync_pids() {
  local n=0 l top
  [[ -r "$DIR/pids" ]] || return 0
  while read -r l top; do
    n=$((n + 1))
    (( n > PIDS_SEEN )) || continue
    case "$l" in '' | *[!0-9]*) continue ;; esac
    (( l > 1 )) || continue
    case "$top" in '' | 1 | *[!0-9]*) top=$l ;; esac
    add_known "$l" "$top"
  done <"$DIR/pids"
  PIDS_SEEN=$n
}

# Sets REQ_ALL and REQ_LIST from the requests added since the last tick.
sync_requests() {
  local n=0 verb arg
  REQ_ALL=""
  REQ_LIST=" "
  [[ -r "$DIR/requests" ]] || return 0
  while read -r verb arg; do
    n=$((n + 1))
    (( n > REQ_SEEN )) || continue
    [[ "$verb" == "kill" ]] || continue
    case "$arg" in
      all) REQ_ALL=1 ;;
      '' | *[!0-9]*) ;;
      *) REQ_LIST+="$arg " ;;
    esac
  done <"$DIR/requests"
  REQ_SEEN=$n
}

# Adds every live descendant of a known live process to its leg's entries. Where /proc has ppid (Git Bash) the process table is read with builtins, no fork; elsewhere one ps -A listing is written to a file in the reap dir (not forked into a pipe) and read the same way.
ingest() {
  local d p pp i j np=0 changed=1 set=" " RP RPP
  RP=()
  RPP=()
  if [[ -r "/proc/$$/ppid" ]]; then
    for d in /proc/[0-9]*; do
      p=${d#/proc/}
      pp=""
      read -r pp <"$d/ppid" 2>/dev/null || continue
      RP[$np]=$p
      RPP[$np]=$pp
      np=$((np + 1))
    done
  else
    ps -A -o pid= -o ppid= >"$DIR/ps" 2>/dev/null || true
    while read -r p pp; do
      case "$p$pp" in '' | *[!0-9]*) continue ;; esac
      RP[$np]=$p
      RPP[$np]=$pp
      np=$((np + 1))
    done <"$DIR/ps" 2>/dev/null
    rm -f -- "$DIR/ps"
  fi
  for (( i = 0; i < K_N; i++ )); do
    if ent_alive "$i"; then set+="${K_PID[$i]} "; fi
  done
  while (( changed )); do
    backstop
    changed=0
    for (( j = 0; j < np; j++ )); do
      case "$set" in *" ${RP[$j]} "*) continue ;; esac
      case "$set" in *" ${RPP[$j]} "*) ;; *) continue ;; esac
      [[ "${RP[$j]}" != "$$" ]] || continue
      find_known "${RPP[$j]}" || continue
      add_known "${RP[$j]}" "${K_TOP[$F]}" "${K_JOB[$F]}"
      set+="${RP[$j]} "
      changed=1
    done
  done
}

# Sets SEL to the indexes of the live leg entries (descendants included, taskkill jobs not) that $1 asks for: "all" or " <leg pid> <leg pid> ".
select_alive() {
  local i
  SEL=" "
  for (( i = 0; i < K_N; i++ )); do
    [[ -z "${K_JOB[$i]}" ]] || continue
    if [[ "$1" != "all" ]]; then
      case "$1" in *" ${K_TOP[$i]} "*) ;; *) continue ;; esac
    fi
    if ent_alive "$i"; then SEL+="$i "; fi
  done
}

# Ruling 41: an entry in its Z window has no start time, so no signal; it stays pending until it anchors.
kill_entries() {
  local i
  PENDING=0
  for i in $SEL; do
    if ent_ours "$i"; then kill -KILL "${K_PID[$i]}" 2>/dev/null || true; else PENDING=1; fi
  done
}

# Ends this batch's taskkill jobs and whatever they started: a hung taskkill is cut here, and a native taskkill under its msys job does not die with it.
cut_jobs() {
  local j i
  ingest
  for j in $TK_JOBS; do
    for (( i = 0; i < K_N; i++ )); do
      [[ "${K_TOP[$i]}" == "$j" ]] || continue
      if ent_ours "$i"; then kill -KILL "${K_PID[$i]}" 2>/dev/null || true; fi
    done
  done
}

# Ends the legs $1 asks for. taskkill first, side by side, for at most WIN seconds; a descendant whose leg is already gone is ended at once, since taskkill is done with that tree; what is alive at the window's end is ended directly at once, hook gone or not (a gate on the hook being gone left a leg whose taskkill hung alive for the hook's whole tail, 41.7 s after the stop in a stamped run), and confirmed for up to 3 ticks; one still alive after that is left for the hook to report.
do_kill() {
  local want=$1 i j k winpid have_tk=0 cut_at initial list=""
  sync_pids
  ingest
  select_alive "$want"
  [[ "$SEL" != " " ]] || return 0
  # A root whose start time is not yet recorded waits one tick for it, and is held if still unrecorded.
  for i in $SEL; do
    if [[ "${K_TOP[$i]}" == "${K_PID[$i]}" ]] && ! ent_ours "$i"; then
      tick
      note_owner
      sync_pids
      ingest
      select_alive "$want"
      [[ "$SEL" != " " ]] || return 0
      break
    fi
  done
  initial=$SEL
  for i in $initial; do list+=" ${K_PID[$i]}"; done
  rec "ending:$list"
  TK_JOBS=" "
  for i in $initial; do
    [[ "${K_TOP[$i]}" == "${K_PID[$i]}" ]] || continue
    ent_ours "$i" || { rec "held-unanchored: ${K_PID[$i]}"; continue; }
    winpid_checked "${K_PID[$i]}" "${K_START[$i]}" || continue
    winpid=$W
    taskkill //T //F //PID "$winpid" &>/dev/null </dev/null 9<&- &
    j=$!
    add_known "$j" "$j" 1
    TK_JOBS+="$j "
    have_tk=1
  done
  cut_at=$((SECONDS + WIN))
  while (( have_tk )); do
    ingest
    select_alive "$want"
    [[ "$SEL" != " " ]] || break
    for i in $SEL; do
      if ! root_alive "${K_TOP[$i]}"; then
        if ent_ours "$i"; then kill -KILL "${K_PID[$i]}" 2>/dev/null || true; else rec "held-unanchored: ${K_PID[$i]}"; fi
      fi
    done
    (( SECONDS < cut_at )) || break
    ! grace_over || break
    tick
    note_owner
  done
  cut_jobs
  # A pending entry (still in its Z window) keeps the passes going past three, at most 3 + SETTLE_TICKS in all.
  for (( k = 0; k < 3 + SETTLE_TICKS && (k < 3 || PENDING); k++ )); do
    ingest
    select_alive "$want"
    [[ "$SEL" != " " ]] || break
    kill_entries
    ! grace_over || break
    tick
    note_owner
  done
  cut_jobs
  for i in $initial; do
    if ! ent_alive "$i"; then rec "ended: ${K_PID[$i]}"; fi
  done
}

# True while a registered leg or one of its descendants is alive.
any_alive() {
  select_alive all
  [[ "$SEL" != " " ]]
}

# Alive while the owner still has the start time read at start; a reused pid, a zombie or an identity unreadable now is gone.
owner_alive() {
  pid_still_ours "$OWNER" "$OWNER_START"
}
# Start-time identity while a start time was read at start; with none read (no /proc and no ps) liveness alone, so a reused pid then holds this process only up to its absolute deadline.
pid_still_ours() {
  if [[ -z "$2" ]]; then kill -0 "$1" 2>/dev/null; return; fi
  proc_is_same "$1" "$2"
}

# True once the work allowed after the hook's death is used up, on the reaper's clock from the stamp of the hook's death.
grace_over() {
  [[ -n "$GONE_AT" ]] && (( SECONDS - GONE_AT >= GRACE_WORK ))
}

# Copies to the record what the hook was last waiting on (cap_at in prepush-cap.sh), so a hook that hung names the wait.
rec_hook_at() {
  local l=""
  { read -r l <"$DIR/at"; } 2>/dev/null || true
  [[ -z "$l" ]] || rec "hook last at: $l"
}

# Stamps the hook's death once, in the record, so a test reads the grace off the reaper's own clock.
mark_gone() {
  [[ -z "$GONE_AT" ]] || return 0
  GONE_AT=$SECONDS
  rec "hook gone: $GONE_AT"
  rec "ticks at hook gone: $TICKS"
  rec_hook_at
}

# Stamps the moment the hook is first seen gone, from inside do_kill's waits as well as from the main loop: the grace runs from the hook's death, and a request being ended when the hook exited (up to 5 s window plus 3 confirm ticks) must not push the stamp, and so the exit, that far late.
note_owner() {
  [[ -n "$GONE_AT" ]] || owner_alive || mark_gone
}

# Ends every descendant of the pid it is given, deepest first; the watchdog itself is a child of this process, so it is skipped.
kill_tree() {
  local parent=$1 p s rest self=""
  # No /proc (macOS): children come from pgrep -P. In the watchdog $$ is the cleanup process, so its own pid is the parent of a command substitution that execs in place.
  if [[ ! -d "${PROC_ROOT:-/proc}/$$" ]]; then
    self=$(exec sh -c 'echo "$PPID"')
    for p in $(pgrep -P "$parent" 2>/dev/null || true); do
      [[ "$p" != "$$" && "$p" != "$self" ]] || continue
      kill_tree "$p"
      kill -KILL "$p" 2>/dev/null || true
    done
    return 0
  fi
  read -r self _ </proc/self/stat 2>/dev/null || self=""
  for p in /proc/[0-9]*; do
    p=${p##*/}
    [[ "$p" != "$self" ]] || continue
    s=$(cat "/proc/$p/stat" 2>/dev/null) || continue
    rest=${s##*) }
    set -- $rest
    [[ "$2" == "$parent" ]] || continue
    kill_tree "$p"
    kill -KILL "$p" 2>/dev/null || true
  done
}

# A second process that ends this one from outside when its own loop cannot (one clock read, absolute deadline).
watchdog() {
  local main=$1 t0=$SECONDS bound gbound gone="" dgone="" main_start="" up_turns=0
  trap - EXIT TERM
  trap '' INT HUP
  # Bound: the effective life limit plus grace, window and slack; the hook gone, the grace past.
  bound=$((EFF_LIFE + GRACE + WIN + 10))
  gbound=$((GRACE + WIN + 10))
  proc_id "$main"
  main_start=$SS
  while :; do
    sleep 1 </dev/null 9<&- 2>/dev/null || exit 0
    pid_still_ours "$main" "$main_start" || exit 0
    # Until the up file exists each turn counts; at the turn bound the start is taken as stalled and ends through the kill path below.
    if [[ ! -e "$DIR/up" ]]; then
      up_turns=$((up_turns + 1))
      if (( up_turns >= ${REAP_UP_TURNS:-20} )); then rec "watchdog: not up after $up_turns turns"; break; fi
    fi
    (( SECONDS - t0 < bound )) || break
    if [[ -z "$gone" ]] && ! owner_alive; then gone=$SECONDS; fi
    if [[ -n "$gone" ]] && (( SECONDS - gone >= gbound )); then break; fi
    if [[ ! -d "$DIR" ]]; then
      [[ -n "$dgone" ]] || dgone=$SECONDS
      (( SECONDS - dgone < 10 )) || break
    fi
  done
  # Ruling 48: with no recorded start for the cleanup process nothing is signaled, since liveness alone proves nothing; the process ends only by its own loop.
  if [[ -n "$main_start" ]]; then
    rec "watchdog: ending the cleanup process $main"
    # Stopped before its tree is walked, so a start that resumes when its stalled child dies cannot write its up file first.
    kill -STOP "$main" 2>/dev/null || true
    kill_tree "$main"
    kill -KILL "$main" 2>/dev/null || true
  fi
  sleep 1 </dev/null 9<&- 2>/dev/null || true
  # Signals only with a recorded start to bind to; the Windows pid is re-proved after its read, so a pid reused under the read is never signaled.
  if [[ -n "$main_start" ]] && winpid_checked "$main" "$main_start"; then
    timeout -s KILL "$WD_TASKKILL_S" taskkill //F //PID "$W" &>/dev/null </dev/null 9<&- || true
  fi
  rm -rf -- "$DIR" 2>/dev/null || true
  exit 0
}

finish() {
  local i
  [[ -z "$FINISHED" ]] || return 0
  FINISHED=1
  # The watchdog is ended only while it still has the start time recorded at launch; without one it ends itself once this process is gone.
  if [[ -n "$WD_PID" ]] && proc_is_same "$WD_PID" "$WD_START"; then kill -KILL "$WD_PID" 2>/dev/null || true; fi
  rec "exit: $SECONDS"
  rec "ticks at exit: $TICKS"
  for (( i = 0; i < K_N; i++ )); do
    if [[ -n "${K_JOB[$i]}" ]] && ent_ours "$i"; then kill -KILL "${K_PID[$i]}" 2>/dev/null || true; fi
  done
  for (( i = 0; i < K_N; i++ )); do
    [[ -z "${K_JOB[$i]}" ]] || continue
    [[ "${K_UNK[$i]}" != named ]] || continue
    if ent_alive "$i"; then
      if [[ -n "${K_UNK[$i]}" ]]; then name_unreadable "$i"; else rec "left running: ${K_PID[$i]}"; fi
    fi
  done
  rm -rf -- "$DIR" 2>/dev/null || true
}
# A test sources the functions without running the loop.
[[ -z "${REAP_SOURCE_ONLY:-}" ]] || return 0
trace_step trap
trap finish EXIT
trap 'exit 143' TERM

proc_id "$OWNER"
OWNER_START=$SS
trace_step owner
owner_alive || exit 1
trace_step watchdog
# The watchdog starts before the first step that can stall (tick_open, winpid_of, the up file), so a stall there ends through its turn bound.
watchdog "$$" </dev/null >/dev/null 2>&1 9<&- &
WD_PID=$!
trace_step wdstart
# The watchdog's start time is recorded here, so finish ends it only while that identity holds.
proc_id "$WD_PID"
WD_START=$SS

trace_step tick
tick_open || exit 1
trace_step winpid
winpid_of "$$"
trace_step up
printf '%s %s\n' "$$" "$W" >"$DIR/up" || exit 1
rec "reaper: pid=$$ winpid=$W owner=$OWNER life=$LIFE grace=$GRACE"
while :; do
  # Its own directory gone means nothing can reach it any more, so it ends.
  [[ -d "$DIR" ]] || exit 0
  tick
  sync_pids
  sync_requests
  DID_ALL=""
  if [[ -n "$REQ_ALL" ]]; then
    do_kill all
    DID_ALL=1
  elif [[ "$REQ_LIST" != " " ]]; then
    do_kill "$REQ_LIST"
  fi
  if [[ -z "$GONE_ENDED" ]] && ! owner_alive; then
    mark_gone
    GONE_ENDED=1
    [[ -n "$DID_ALL" ]] || do_kill all
  fi
  if (( LIFE > 0 && SECONDS - START >= LIFE )); then
    if [[ -z "$GONE_ENDED" ]]; then rec "life limit: the hook is still running"; rec_hook_at; do_kill all; fi
    break
  fi
  if [[ -n "$GONE_AT" ]]; then
    any_alive || break
    ! grace_over || break
  else
    ingest
  fi
done
