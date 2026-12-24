#!/usr/bin/env bash
# Usage: run-with-deadline.sh <seconds> <command...>
# Runs the command; one that has not ended after <seconds> is killed and run once more, with a process listing printed
# just before the kill. A command that ends before the deadline, green or red, is never rerun: its exit code is this
# script's.
set -u
if [ "$#" -lt 2 ]; then
  echo "usage: run-with-deadline.sh <seconds> <command...>" >&2
  exit 2
fi
deadline="$1"
shift
lead="${RUN_DEADLINE_PS_LEAD:-30}"
for attempt in 1 2; do
  started=$SECONDS
  (
    trap 'kill $(jobs -p) 2>/dev/null; exit 0' TERM
    sleep "$((deadline - lead))" >/dev/null 2>&1 &
    wait $! && ps -eo pid,ppid,stat,etimes,args --forest
  ) &
  watcher=$!
  timeout -k "${RUN_DEADLINE_KILL_AFTER:-30}" "$deadline" "$@"
  status=$?
  kill "$watcher" 2>/dev/null
  wait "$watcher" 2>/dev/null
  # 124: ended at the deadline; 137: had to be killed. A 137 before the deadline is someone else's kill.
  if { [ "$status" -ne 124 ] && [ "$status" -ne 137 ]; } || [ $((SECONDS - started)) -lt "$deadline" ]; then
    exit "$status"
  fi
  echo "::warning::attempt $attempt of 2 did not end within ${deadline} s (exit $status): $*"
done
exit "$status"
