#!/usr/bin/env bash
# Decides whether a push runs the full test suite. An open pull request whose merge is clean at the pushed commit runs it
# there, so the push does not (plan 2027-01-02-full-suite-on-github, Task 2).
# Prints suite=true or suite=false on stdout, one line; messages go to stderr. Always exits 0: any doubt runs the suite.
# Env: EVENT (github.event_name), REPOSITORY (owner/name), BRANCH (the pushed branch), SHA (the pushed commit),
# GH_TOKEN, RETRY_SLEEP_S (seconds between asks, default 3).
set -u

if [ "${EVENT:-}" = "pull_request" ]; then
  echo "suite=true"
  exit 0
fi

owner="${REPOSITORY%%/*}"
if ! numbers=$(gh api "repos/$REPOSITORY/pulls?state=open&head=${owner}:$BRANCH" --jq '.[].number' 2>/dev/null); then
  echo "push-suite-needed: the pull request list failed: the suite runs" >&2
  echo "suite=true"
  exit 0
fi

held=false
for number in $numbers; do
  mergeable=""
  sha=""
  for attempt in 1 2 3 4 5; do
    answer=$(gh api "repos/$REPOSITORY/pulls/$number" --jq '"\(.mergeable) \(.head.sha)"' 2>/dev/null) || answer=""
    read -r mergeable sha <<< "$answer"
    if { [ "$mergeable" = "true" ] || [ "$mergeable" = "false" ]; } && [ "$sha" = "$SHA" ]; then
      break
    fi
    if [ "$attempt" -lt 5 ]; then
      sleep "${RETRY_SLEEP_S:-3}"
    fi
  done
  if [ "$mergeable" = "true" ] && [ "$sha" = "$SHA" ]; then
    echo "push-suite-needed: pull request #$number merges cleanly at this commit: it runs the suite" >&2
    held=true
  fi
done

if [ "$held" = "true" ]; then
  echo "suite=false"
else
  echo "suite=true"
fi
exit 0
