#!/usr/bin/env bash
# Runs one pre-push leg in a kill-on-close Job Object (prepush-job.ps1, Git Bash on Windows) or its own process group (exec of scripts/prepush-jobrun.mjs elsewhere); --result-file gets one outcome word (leg, deadline, stop, owner, refused, supervise-error) and the exit is the leg's code on leg, else 124 deadline, 125 stop file, 126 owner gone, 127 program not found, 69 no launcher, 70 launch refused, 71 supervise error, 2 usage.
set -u

usage() {
  echo "leg-run: usage: leg-run.sh --owner-winpid N --stop-file P --deadline-s S --result-file P -- cmd args..." >&2
  exit 2
}

is_positive_int() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "${#1}" -le 10 ] || return 1
  [ "$1" -gt 0 ] && [ "$1" -le 2147483647 ]
}

owner=""
stop=""
deadline=""
result=""
while [ $# -gt 0 ]; do
  case "$1" in
    --owner-winpid) [ $# -ge 2 ] || usage; owner="$2"; shift 2 ;;
    --stop-file) [ $# -ge 2 ] || usage; stop="$2"; shift 2 ;;
    --deadline-s) [ $# -ge 2 ] || usage; deadline="$2"; shift 2 ;;
    --result-file) [ $# -ge 2 ] || usage; result="$2"; shift 2 ;;
    --) shift; break ;;
    *) usage ;;
  esac
done
[ $# -ge 1 ] || usage
is_positive_int "$owner" || usage
is_positive_int "$deadline" || usage
[ -n "$stop" ] || usage
[ -n "$result" ] || usage
: > "$result" 2>/dev/null || { echo "leg-run: cannot write the result file: $result" >&2; exit 2; }

refuse() {
  echo "leg-run: $1" >&2
  printf 'refused' > "$result"
  exit "$2"
}

here=$(cd "$(dirname "$0")" && pwd) || refuse "cannot resolve the launcher directory" 70

case "$(uname -s)" in
  MINGW*|MSYS*) ;;
  *)
    # exec keeps this pid, so the launcher's process.ppid is the caller, the owner (ADR decision 2).
    command -v node >/dev/null 2>&1 || refuse "no node on PATH; the POSIX launcher cannot run" 69
    printf 'supervise-error' > "$result"
    exec node "$here/../scripts/prepush-jobrun.mjs" --owner-winpid "$owner" --stop-file "$stop" --deadline-s "$deadline" --result-file "$result" -- "$@"
    ;;
esac

prog=$(command -v "$1")
case "$prog" in
  /*) ;;
  *) refuse "cannot resolve program: $1" 127 ;;
esac
if [ -f "$prog.exe" ]; then prog="$prog.exe"; fi
case "$prog" in
  */[Ss]ystem32/[Bb]ash|*/[Ss]ystem32/[Bb]ash.exe|*/[Ss]ystem32/[Ss]h|*/[Ss]ystem32/[Ss]h.exe)
    refuse "refusing $prog (the WSL bash shadows Git Bash); pass /usr/bin/bash" 127 ;;
esac
prog_win=$(cygpath -w "$prog") || refuse "cannot convert program path: $prog" 127
shift

work=$(mktemp -d "${TMPDIR:-/tmp}/leg-run.XXXXXX") || refuse "cannot create a work directory" 70
trap 'rm -rf "$work"' EXIT
argv_file="$work/argv.bin"
printf '%s\000' "$prog_win" ${1+"$@"} > "$argv_file" || refuse "cannot write the argument file" 70

ps_exe="$(cygpath -u "${SYSTEMROOT:-C:/Windows}")/System32/WindowsPowerShell/v1.0/powershell.exe"
[ -x "$ps_exe" ] || refuse "no Windows PowerShell at $ps_exe; the job launcher cannot run" 69
ps1_win=$(cygpath -a -w "$here/prepush-job.ps1") || refuse "cannot convert the launcher path" 70
stop_win=$(cygpath -a -w "$stop") || refuse "cannot convert the stop file path" 70
argv_win=$(cygpath -a -w "$argv_file") || refuse "cannot convert the argument file path" 70
result_win=$(cygpath -a -w "$result") || refuse "cannot convert the result file path" 70
"$ps_exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$ps1_win" -OwnerWinpid "$owner" -StopFile "$stop_win" -DeadlineS "$deadline" -CommandFile "$argv_win" -ResultFile "$result_win"
code=$?
word=$(cat "$result" 2>/dev/null)
case "$word" in
  leg|deadline|stop|owner|refused|supervise-error) exit "$code" ;;
esac
printf 'supervise-error' > "$result"
echo "leg-run: the launcher recorded no outcome (exit $code)" >&2
exit 71
