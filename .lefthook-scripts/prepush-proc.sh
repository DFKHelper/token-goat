#!/usr/bin/env bash
# Process identity for the pre-push helpers, sourced by prepush-reaper.sh and prepush-cap.sh; no top-level effects, Bash 3.2 compatible (tests/guards/lefthook_scripts_run_on_bash_3_2.test.ts).
# Sets ST (state, field 3) and SS (start time, field 22) for pid $1 from /proc/<pid>/stat; both stay empty when unreadable.
proc_id() {
  local stat rest pid=$1
  ST=""
  SS=""
  [[ -r "/proc/$pid/stat" ]] || return 0
  read -r stat <"/proc/$pid/stat" 2>/dev/null || return 0
  [[ "$stat" == *") "* ]] || return 0
  rest=${stat##*) }
  set -- $rest
  ST=${1:-}
  SS=${20:-}
}
# True while pid $1 is the process whose start time is $2: a reused pid, a zombie or an unreadable identity is not.
proc_is_same() {
  proc_id "$1"
  [[ -n "$SS" && "$SS" == "$2" && "$ST" != Z && "$ST" != X ]]
}
