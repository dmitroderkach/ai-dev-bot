#!/usr/bin/env bash
# Scheduled tasks of the owner (docs/DEV_WORKER.md, "Scheduled tasks"): the dev-bot Lambda checks state/scheduled/
# every minute and sends a due task as the owner's message (starting the worker when it sleeps).
#
#   schedule add "<YYYY-MM-DD HH:MM>" "<task>" [time zone]   one-off: time in the owner's working time zone
#                                                             (state/settings.json) unless a zone is given; in the future
#   schedule add "<task>" --repeat '<repeat JSON>'            recurring series, as a DRAFT: it runs only after the owner's
#                                                             ✅ (dev-bot has the fast lane send the rule with the buttons)
#       repeat: {"freq":"daily|weekly|monthly|yearly","interval":N,"byWeekday":["MO","TH"],"byMonthDay":1..31|-1,
#                "time":"HH:MM","start":"YYYY-MM-DD","until":"YYYY-MM-DD","count":N}; daily at most often; the time is
#                the owner's wall clock in the current working zone
#   schedule list                                             one-off tasks and series (rule, state, next run)
#   schedule cancel <id>                                      a one-off task or a whole series
#   schedule skip|pause|resume <id>                           a series: skip the next run only / pause / resume
#   schedule unskip <id> [YYYY-MM-DD]                         bring a skipped run back (default: the nearest ahead)
#   schedule update <id> [--text "<task>"] [--repeat '<partial repeat JSON>']   waits for the owner's ✅ (sent to the chat)
set -euo pipefail

PREFIX="s3://${STATE_BUCKET:?}/state/scheduled"
# Series operations: the same module as the fast lane's tools (src/utils/schedule/SeriesLifecycle.ts, src/utils/Recurrence.ts)
CLI="${SCHEDULE_CLI:-/opt/dev-worker/dist/cli/schedule.js}"
[[ -f "${CLI}" ]] || CLI="$(dirname "$(readlink -f "$0")")/dist/cli/schedule.js"

# The owner's working time zone: state/settings.json (shared.timeZone, written by both lanes' /timezone), the old
# state/meta.json as a fallback
owner_zone() {
  local zone
  zone="$(aws s3 cp "s3://${STATE_BUCKET}/state/settings.json" - 2>/dev/null | jq -r '.shared.timeZone // empty' 2>/dev/null || true)"
  [[ -n "${zone}" ]] || zone="$(aws s3 cp "s3://${STATE_BUCKET}/state/meta.json" - 2>/dev/null | jq -r '.timeZone // empty' 2>/dev/null || true)"
  echo "${zone}"
}

case "${1:-}" in
  add)
    if [[ "${3:-}" == "--repeat" ]]; then
      exec node "${CLI}" add "${2:?task text}" "${4:?repeat JSON}"
    fi
    when="${2:?time, e.g. \"2026-11-10 18:00\"}"
    text="${3:?task text}"
    zone="${4:-$(owner_zone)}"
    zone="${zone:-Europe/Warsaw}"
    due="$(TZ=UTC date -d "TZ=\"${zone}\" ${when}" +%Y-%m-%dT%H:%M:%SZ)"
    if [[ "$(date -u -d "${due}" +%s)" -le "$(date -u +%s)" ]]; then
      echo "schedule: ${when} (${zone}) = ${due} is not in the future" >&2
      exit 1
    fi
    id="$(date -u +%Y%m%dT%H%M%S)-${RANDOM}"
    jq -n --arg id "${id}" --arg due "${due}" --arg zone "${zone}" --arg text "${text}" \
      --arg created "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      '{id: $id, dueAt: $due, timeZone: $zone, text: $text, createdAt: $created}' |
      aws s3 cp - "${PREFIX}/${id}.json" --quiet
    echo "scheduled ${id}: ${due} UTC = ${when} ${zone}"
    ;;
  list | skip | unskip | pause | resume | update)
    exec node "${CLI}" "$@"
    ;;
  cancel)
    aws s3 rm "${PREFIX}/${2:?id}.json" --quiet
    echo "cancelled ${2}"
    ;;
  *)
    sed -n '4,16p' "$0"
    exit 2
    ;;
esac
