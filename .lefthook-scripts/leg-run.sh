#!/usr/bin/env bash
# Runs one pre-push leg inside a kill-on-close Job Object via prepush-job.ps1 on Git Bash for Windows; exits with the leg's code, 124 deadline, 125 stop file, 126 owner gone, 70 launch refused, 69 no Windows launcher, 2 usage, 127 program not found.
set -u

usage() {
  echo "leg-run: usage: leg-run.sh --owner-winpid N --stop-file P --deadline-s S -- cmd args..." >&2
  exit 2
}

is_positive_int() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$1" -gt 0 ]
}

owner=""
stop=""
deadline=""
while [ $# -gt 0 ]; do
  case "$1" in
    --owner-winpid) [ $# -ge 2 ] || usage; owner="$2"; shift 2 ;;
    --stop-file) [ $# -ge 2 ] || usage; stop="$2"; shift 2 ;;
    --deadline-s) [ $# -ge 2 ] || usage; deadline="$2"; shift 2 ;;
    --) shift; break ;;
    *) usage ;;
  esac
done
[ $# -ge 1 ] || usage
is_positive_int "$owner" || usage
is_positive_int "$deadline" || usage
[ -n "$stop" ] || usage

case "$(uname -s)" in
  MINGW*|MSYS*) ;;
  *) echo "leg-run: no Windows job launcher on this host; the POSIX launcher (task 3) is required" >&2; exit 69 ;;
esac

prog=$(command -v "$1")
case "$prog" in
  /*) ;;
  *) echo "leg-run: cannot resolve program: $1" >&2; exit 127 ;;
esac
if [ -f "$prog.exe" ]; then prog="$prog.exe"; fi
case "$prog" in
  */[Ss]ystem32/[Bb]ash|*/[Ss]ystem32/[Bb]ash.exe|*/[Ss]ystem32/[Ss]h|*/[Ss]ystem32/[Ss]h.exe)
    echo "leg-run: refusing $prog (the WSL bash shadows Git Bash); pass /usr/bin/bash" >&2; exit 127 ;;
esac
prog_win=$(cygpath -w "$prog") || exit 127
shift

work=$(mktemp -d "${TMPDIR:-/tmp}/leg-run.XXXXXX") || { echo "leg-run: cannot create a work directory" >&2; exit 70; }
trap 'rm -rf "$work"' EXIT
argv_file="$work/argv.bin"
printf '%s\000' "$prog_win" ${1+"$@"} > "$argv_file" || { echo "leg-run: cannot write the argument file" >&2; exit 70; }

here=$(cd "$(dirname "$0")" && pwd) || exit 70
ps_exe="$(cygpath -u "${SYSTEMROOT:-C:/Windows}")/System32/WindowsPowerShell/v1.0/powershell.exe"
ps1_win=$(cygpath -a -w "$here/prepush-job.ps1") || exit 70
stop_win=$(cygpath -a -w "$stop") || exit 70
argv_win=$(cygpath -a -w "$argv_file") || exit 70
"$ps_exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$ps1_win" -OwnerWinpid "$owner" -StopFile "$stop_win" -DeadlineS "$deadline" -CommandFile "$argv_win"
exit $?
