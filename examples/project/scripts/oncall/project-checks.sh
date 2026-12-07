#!/usr/bin/env bash
# The example project's daily checks (examples/project/.github/workflows/oncall.yml; docs/ONCALL.md, "Agent runs in a
# project"): a project replaces this with whatever it watches (its tests against production, metrics, scans of an
# external API). Two parts, so the checks can run in a job of their own and the decision in the on-call job, after the
# chat language (the action chat-language gives CHAT_LANGUAGE):
#   checks   runs each check, one shell command per line of ONCALL_CHECKS (default: the project's tests), and leaves
#              oncall/results-summary.json  {found, total, passed: [command], failed: [{command, exit, error}]} (the
#                                           instructions, scripts/oncall/instructions.md, tell the agent how to read it);
#              oncall/checks/<n>.log        each check's whole output;
#   decide   from oncall/results-summary.json, for the agent run:
#              oncall/decision              report=yes when a check failed, with the reason in the chat language
#                                           (CHAT_LANGUAGE: en, uk, pl; English by default); report=no otherwise;
#              oncall/fallback.txt          the failed checks' last lines, for the message when the investigation fails.
#   (none)   both, one after the other.
# Exits 0 whatever the checks did: a failed check is a finding, not a broken run.
set -euo pipefail

CHECKS=${ONCALL_CHECKS:-npm test}
ERROR_LINES=20
SUMMARY=oncall/results-summary.json

checks() {
  mkdir -p oncall/checks
  local summary='{"found": true, "total": 0, "passed": [], "failed": []}' index=0 command log status
  while IFS= read -r command; do
    [[ -n ${command//[[:space:]]/} ]] || continue
    index=$((index + 1))
    log=oncall/checks/$index.log
    status=0
    bash -c "$command" >"$log" 2>&1 || status=$?
    echo "check $index: exit $status: $command"
    if ((status == 0)); then
      summary=$(jq --arg c "$command" '.total += 1 | .passed += [$c]' <<<"$summary")
    else
      summary=$(jq --arg c "$command" --argjson s "$status" --arg e "$(tail -n "$ERROR_LINES" "$log")" \
        '.total += 1 | .failed += [{command: $c, exit: $s, error: $e}]' <<<"$summary")
    fi
  done <<<"$CHECKS"
  echo "$summary" >"$SUMMARY"
}

decide() {
  # No results (the checks job broke): no decision, and the agent run reports that the checks left none
  [[ -f $SUMMARY ]] || return 0
  local failed total reason
  failed=$(jq '.failed | length' "$SUMMARY")
  total=$(jq '.total' "$SUMMARY")
  if ((failed == 0)); then
    echo 'report=no' >oncall/decision
    return 0
  fi
  case "${CHAT_LANGUAGE:-en}" in
    uk) reason="$failed з $total перевірок впали" ;;
    pl) reason="$failed z $total sprawdzeń nie przeszło" ;;
    *) reason="$failed of $total checks failed" ;;
  esac
  printf 'report=yes\nreason=%s\n' "$reason" >oncall/decision
  jq -r '.failed[] | "\(.command) (exit \(.exit)):\n\(.error)\n"' "$SUMMARY" >oncall/fallback.txt
}

case "${1:-}" in
  checks) checks ;;
  decide) decide ;;
  '')
    checks
    decide
    ;;
  *)
    echo "usage: project-checks.sh [checks | decide]" >&2
    exit 1
    ;;
esac
