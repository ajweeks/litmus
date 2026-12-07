#!/usr/bin/env bash
# Which agents are working in this checkout right now: one line each, "<id>  <started>  <task>".
# Agents register when they start, unregister when they finish, and check it before doing
# something that assumes they're alone (such as staging a commit).
#
#   scripts/agents.sh start "what I'm doing"   register; prints your id (keep it)
#   scripts/agents.sh stop <id>                unregister
#   scripts/agents.sh list                     everyone registered
#   scripts/agents.sh others <id>              everyone but you; exits 1 if there's nobody else
#
# Entries older than STALE_HOURS (default 12) are dropped, so a crashed agent doesn't linger.
# Every read and write happens under a lock.
set -euo pipefail

root="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
file="$root/.claude/agents-running.txt"
lock="$file.lock"
stale_secs=$(( ${STALE_HOURS:-12} * 3600 ))
mkdir -p "$(dirname "$file")"
touch "$file"

# Run "$@" holding the lock: flock where it exists, otherwise an atomic mkdir.
with_lock() {
  if command -v flock >/dev/null 2>&1; then
    (flock -w 10 9 || { echo "agents.sh: couldn't get the lock" >&2; exit 1; }; "$@") 9>"$lock"
  else
    local tries=0
    until mkdir "$lock.d" 2>/dev/null; do
      (( ++tries > 100 )) && { echo "agents.sh: couldn't get the lock (remove $lock.d if stale)" >&2; exit 1; }
      sleep 0.1
    done
    trap 'rmdir "$lock.d" 2>/dev/null' EXIT
    "$@"
    rmdir "$lock.d"
    trap - EXIT
  fi
}

# Drop entries older than the stale limit. Lines are "<id>  <epoch>  <task>" on disk.
prune() {
  local now; now=$(date +%s)
  awk -v now="$now" -v max="$stale_secs" -F '  ' 'NF >= 3 && now - $2 <= max' "$file" >"$file.tmp" || true
  mv "$file.tmp" "$file"
}

# Print entries (optionally all but one id) with a readable start time.
show() {
  local skip="${1:-}" found=1
  while IFS= read -r line; do
    local id="${line%%  *}" rest="${line#*  }"
    local started="${rest%%  *}" task="${rest#*  }"
    [[ -n "$skip" && "$id" == "$skip" ]] && continue
    printf '%s  %s  %s\n' "$id" "$(date -d "@$started" '+%Y-%m-%d %H:%M' 2>/dev/null || date -r "$started" '+%Y-%m-%d %H:%M')" "$task"
    found=0
  done <"$file"
  return $found
}

do_start() {
  prune
  local id; id="agent-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
  # One line: no newlines or the field separator in the task, and keep it short.
  local task; task="$(printf '%s' "$1" | tr '\n\t' '  ' | sed 's/  */ /g' | cut -c1-120)"
  printf '%s  %s  %s\n' "$id" "$(date +%s)" "$task" >>"$file"
  echo "$id"
}

do_stop() {
  awk -v id="$1" -F '  ' '$1 != id' "$file" >"$file.tmp" || true
  mv "$file.tmp" "$file"
}

case "${1:-}" in
  start)
    [[ -n "${2:-}" ]] || { echo "usage: $0 start \"task\"" >&2; exit 2; }
    with_lock do_start "$2" ;;
  stop)
    [[ -n "${2:-}" ]] || { echo "usage: $0 stop <id>" >&2; exit 2; }
    with_lock do_stop "$2" ;;
  list)
    with_lock prune
    show || true ;;
  others)
    [[ -n "${2:-}" ]] || { echo "usage: $0 others <id>" >&2; exit 2; }
    with_lock prune
    show "$2" ;;
  *)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 2 ;;
esac
