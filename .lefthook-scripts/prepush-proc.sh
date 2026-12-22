#!/usr/bin/env bash
# Process identity: sets ST, PP (ppid) and SS (start) for pid $1 from /proc or ps; empty if unreadable.

# Sourced by prepush-reaper.sh and prepush-cap.sh; Bash 3.2 safe, see lefthook_scripts_run_on_bash_3_2.test.ts.
proc_id() {
  local stat rest out pid=$1 root=${PROC_ROOT:-/proc}
  ST=""
  PP=""
  SS=""
  if [[ ! -d "$root/$$" ]]; then
    out=$("${PS_BIN:-ps}" -o stat= -o ppid= -o lstart= -p "$pid" 2>/dev/null) || return 0
    set -- $out
    (( $# > 0 )) || return 0
    ST=${1:0:1}
    PP=${2:-}
    if (( $# > 2 )); then shift 2; SS="$*"; fi
    return 0
  fi
  [[ -r "$root/$pid/stat" ]] || return 0
  read -r stat <"$root/$pid/stat" 2>/dev/null || return 0
  [[ "$stat" == *") "* ]] || return 0
  rest=${stat##*) }
  set -- $rest
  ST=${1:-}
  PP=${2:-}
  SS=${20:-}
}
# True while pid $1 is the process whose start time is $2: a reused pid, a zombie or an unreadable identity is not.
proc_is_same() {
  proc_id "$1"
  [[ -n "$SS" && "$SS" == "$2" && "$ST" != Z && "$ST" != X ]]
}
# True while pid $1 exists: its /proc directory where /proc names this process, else kill -0. A failed identity read is no proof that the pid is gone.
pid_exists() {
  local root=${PROC_ROOT:-/proc}
  if [[ -d "$root/$$" ]]; then [[ -d "$root/$1" ]]; else kill -0 "$1" 2>/dev/null; fi
}
# True when a process identity can be read here: /proc or ps (PROC_ROOT and PS_BIN override them for tests). With neither, no pid is proven, so none is signaled (Ruling 47).
proc_identity_source() {
  [[ -d "${PROC_ROOT:-/proc}/$$" ]] || command -v "${PS_BIN:-ps}" >/dev/null 2>&1
}
winpid_of() {
  W=""
  if [[ -r "/proc/$1/winpid" ]]; then read -r W <"/proc/$1/winpid" 2>/dev/null || W=""; fi
}
# Sets W to the Windows pid of $1 only when the read is bound to one start time: $1 must have start $2 (or, with no $2, the start time it has when checked), unchanged before and after the read, so a pid reused under the read is never returned.
winpid_checked() {
  local before
  W=""
  proc_id "$1"
  before=$SS
  [[ -n "$before" && "$ST" != Z && "$ST" != X ]] || return 1
  [[ -z "$2" || "$before" == "$2" ]] || return 1
  winpid_of "$1"
  proc_is_same "$1" "$before" || { W=""; return 1; }
  [[ -n "$W" ]]
}
