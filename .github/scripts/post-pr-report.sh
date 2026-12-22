#!/usr/bin/env bash
# Builds the pull request's report comment and posts it, over the earlier one when there is one.
# Usage: post-pr-report.sh <repository> <pull request number> <coverage text when there is no summary>
# Reads, in the current directory: tokscan.md, jscpd/jscpd-report.md, coverage/summary.md (each may be missing).
# Needs GH_TOKEN; REPORT_DRY_RUN=1 prints the comment and posts nothing.
set -euo pipefail
repo="$1"
number="$2"
no_coverage="$3"
marker="<!-- pr-checks-report -->"

{
  echo "$marker"
  echo "## PR report"
  if [ -f tokscan.md ]; then cat tokscan.md; else echo "No token report."; fi
  echo
  echo "### Duplicated code (jscpd, ≥ 12 lines)"
  if [ -f jscpd/jscpd-report.md ]; then head -n 40 jscpd/jscpd-report.md; else echo "No report."; fi
  echo
  echo "### Coverage (bun test --coverage)"
  if [ -f coverage/summary.md ]; then cat coverage/summary.md; else echo "$no_coverage"; fi
} > report.md

if [ "${REPORT_DRY_RUN:-}" = "1" ]; then
  cat report.md
  exit 0
fi

id=$(gh api "repos/$repo/issues/$number/comments" --paginate \
  --jq ".[] | select(.body | startswith(\"$marker\")) | .id" | sed -n 1p)
if [ -n "$id" ]; then
  gh api -X PATCH "repos/$repo/issues/comments/$id" -F body=@report.md > /dev/null
else
  gh pr comment "$number" --repo "$repo" --body-file report.md
fi
