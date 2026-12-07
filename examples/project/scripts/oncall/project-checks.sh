#!/usr/bin/env bash
# The example project's daily checks (examples/project/.github/workflows/oncall.yml; docs/ONCALL.md, "Agent runs in a
# project"): a project replaces this with whatever it watches (its tests against production, metrics, scans of an
# external API). It runs each check, one shell command per line of ONCALL_CHECKS (default: the project's tests), and
# leaves for the agent run:
#   oncall/results-summary.json  {found, total, passed: [command], failed: [{command, exit, error}]} (the instructions,
#                                scripts/oncall/instructions.md, tell the agent how to read it);
#   oncall/checks/<n>.log        each check's whole output;
#   oncall/decision              report=yes when a check failed, with the reason in the chat language (CHAT_LANGUAGE:
#                                the code chat-language.yml gives; English by default);
#   oncall/fallback.txt          the failed checks' last lines, for the message when the investigation fails.
# Exits 0 whatever the checks did: a failed check is a finding, not a broken run.
set -euo pipefail

CHECKS=${ONCALL_CHECKS:-npm test}
ERROR_LINES=20

mkdir -p oncall/checks
summary='{"found": true, "total": 0, "passed": [], "failed": []}'
index=0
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
echo "$summary" >oncall/results-summary.json

failed=$(jq '.failed | length' <<<"$summary")
total=$(jq '.total' <<<"$summary")
if ((failed == 0)); then
  echo 'report=no' >oncall/decision
  exit 0
fi
case "${CHAT_LANGUAGE:-en}" in
  uk) reason="$failed з $total перевірок впали" ;;
  pl) reason="$failed z $total sprawdzeń nie przeszło" ;;
  *) reason="$failed of $total checks failed" ;;
esac
printf 'report=yes\nreason=%s\n' "$reason" >oncall/decision
jq -r '.failed[] | "\(.command) (exit \(.exit)):\n\(.error)\n"' <<<"$summary" >oncall/fallback.txt
