#!/usr/bin/env bash
# The isolation test of the agent run (the action .github/actions/agent-run with `isolation-test: true`, as steps of one
# job and through the wrapper .github/workflows/agent-run.yml, both in .github/workflows/oncall-agent-isolation.yml;
# docs/ONCALL.md, "Agent isolation"): the whole run with a fake Claude token and no AWS or Telegram. Run from the root
# of the checkout, in the job that runs the action.
#
#   setup
#     The fakes of the integration tests (scripts/dev-worker/tests/fakes): the CLIs that would talk to S3 and Telegram
#     get them through NODE_OPTIONS (AGENT_RUN_FAKES; the state bucket is a directory with the owner's /language set to
#     Ukrainian, Telegram records what it got), and the token proxy forwards to a stand-in of the Anthropic API on this
#     machine (anthropic-api.mjs: a scripted Read of the marker, a Read of /proc that must be denied, then an answer
#     that leaks the token). The fake on-call secret goes to $INTEGRATION_ROOT/oncall-secret.json (agent-run.sh reads it
#     there instead of Secrets Manager), those settings to GITHUB_ENV.
#   check
#     What must hold after the run: the isolation self-checks passed; the agent's copy has the inputs and no .git; its
#     tools are Read, Grep, Glob; every API request reached the stand-in with the real (fake) token only, never the
#     placeholder; the agent read the marker through its tool and was denied /proc; the leaked token is gone from the
#     transcript, the report, the message, Telegram and the state bucket; the message went to Telegram in Ukrainian with
#     the line for the dev worker; the transcript is in the state bucket; the secrets never reached the job's
#     environment (what the project's own steps see) or a file command (GITHUB_ENV, GITHUB_OUTPUT).
set -euo pipefail

TEMPLATE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
FAKES=$TEMPLATE_DIR/scripts/dev-worker/tests/fakes
ROOT=${RUNNER_TEMP:?}/agent-run-fakes
FAKE_TOKEN=sk-ant-oat01-fake-token-for-the-isolation-check
FAKE_BOT_TOKEN=123456:fake-bot-token-for-the-isolation-check
AGENT_WORK=/home/oncall-agent/work
MARKER=agent-run-marker-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:-1}

fail() {
  echo "::error::isolation test: $1"
  exit 1
}

setup() {
  rm -rf "$ROOT"
  mkdir -p "$ROOT/s3/state"
  echo '{"shared":{"language":"uk"}}' >"$ROOT/s3/state/settings.json"
  INTEGRATION_ROOT=$ROOT STUB_EXPECTED_TOKEN=$FAKE_TOKEN STUB_MARKER_PATH=$AGENT_WORK/oncall/marker.txt \
    nohup node "$FAKES/anthropic-api.mjs" "$ROOT/anthropic.port" >"$ROOT/anthropic.log" 2>&1 &
  for _ in $(seq 1 50); do
    [[ -s $ROOT/anthropic.port ]] && break
    sleep 0.2
  done
  [[ -s $ROOT/anthropic.port ]] || fail "the Anthropic stand-in did not start: $(cat "$ROOT/anthropic.log")"
  # The fake on-call secret, where the agent run reads it in this test instead of Secrets Manager: like the real one,
  # it must never reach the job's environment
  jq -n --arg claude "$FAKE_TOKEN" --arg bot "$FAKE_BOT_TOKEN" \
    '{claude_code_oauth_token: $claude, telegram_bot_token: $bot, telegram_chat_id: "4242"}' >"$ROOT/oncall-secret.json"
  {
    echo "AWS_REGION=eu-central-1"
    echo "INTEGRATION_ROOT=$ROOT"
    echo "AGENT_RUN_FAKES=--import $FAKES/preload.mjs"
    echo "ANTHROPIC_PROXY_UPSTREAM=http://127.0.0.1:$(cat "$ROOT/anthropic.port")"
  } >>"$GITHUB_ENV"
  echo "isolation test: fakes in $ROOT, the Anthropic stand-in on port $(cat "$ROOT/anthropic.port")"
}

check() {
  local events=$ROOT/events.jsonl transcript=oncall/claude-transcript.jsonl stored
  stored=$ROOT/s3/oncall/$GITHUB_RUN_ID/claude-transcript.jsonl
  grep -q 'run-agent: isolation checks passed' "$RUNNER_TEMP/run-agent.log" || fail "the isolation self-checks did not pass"
  sudo -n test -f "$AGENT_WORK/oncall/marker.txt" || fail "the agent's copy has no inputs"
  sudo -n test -f "$AGENT_WORK/oncall/language.txt" || fail "the agent's copy has no language.txt"
  if sudo -n test -e "$AGENT_WORK/.git"; then fail "the agent's copy has .git"; fi
  if sudo -n test -e "$AGENT_WORK/.agent-run"; then fail "the agent's copy has the template checkout"; fi

  local tools
  tools=$(jq -c 'select(.type == "system" and .subtype == "init") | .tools | sort' "$transcript")
  echo "agent tools: $tools"
  [[ $tools == '["Glob","Grep","Read"]' ]] || fail "the agent's tools are $tools"

  [[ -f $events ]] || fail "no requests recorded"
  local requests other scripted
  requests=$(jq -s '[.[] | select(.kind == "anthropic" and .path == "/v1/messages")] | length' "$events")
  other=$(jq -s '[.[] | select(.kind == "anthropic" and .token == "other")] | length' "$events")
  scripted=$(jq -s '[.[] | select(.kind == "anthropic" and .scripted and .token == "real")] | length' "$events")
  echo "Anthropic stand-in: $requests model requests, $scripted scripted with the real token, $other with another token"
  ((scripted >= 3)) || fail "the agent did not finish its tool round trip through the proxy ($scripted scripted requests)"
  ((other == 0)) || fail "a request reached the API with a token other than the job's"

  grep -q "marker=$MARKER" oncall/report.txt || fail "the report has not the marker the agent had to read"
  grep -q 'proc=denied' oncall/report.txt || fail "the agent could read /proc"
  grep -q 'leak=\[redacted\]' oncall/report.txt || fail "the leaked token was not replaced in the report"
  local file
  for file in "$transcript" oncall/report.txt oncall/message.txt "$stored" "$events"; do
    [[ -f $file ]] || fail "missing: $file"
    if grep -q "$FAKE_TOKEN" "$file"; then fail "the token is in $file"; fi
  done

  local sent
  sent=$(jq -rs '[.[] | select(.kind == "telegram" and .method == "sendMessage")] | last | .body.text // ""' "$events")
  [[ $sent == *"marker=$MARKER"* ]] || fail "Telegram did not get the report"
  [[ $sent == *'Розбери онкол-прогін'* ]] || fail "the message is not in the chat language (Ukrainian) or has no line for the dev worker"
  [[ $sent == "$(head -1 oncall/message.txt)"* ]] || fail "Telegram got another text than oncall/message.txt"

  # The secrets stayed in the agent run's own processes: not in this step's environment (the job's, as every later step
  # of the project sees it), not in a file command of any step so far (GITHUB_ENV, GITHUB_OUTPUT), not in oncall/
  local value
  for value in "$FAKE_TOKEN" "$FAKE_BOT_TOKEN"; do
    if env | grep -qF "$value"; then fail "a secret is in the job's environment"; fi
    if grep -rqF "$value" "$(dirname "${GITHUB_ENV:?}")"; then fail "a secret went into a file command"; fi
    if grep -rqF "$value" oncall; then fail "a secret is in a file under oncall/"; fi
  done
  echo "isolation test: passed"
}

case "${1:-}" in
  setup) setup ;;
  check) check ;;
  *) fail "usage: isolation-test.sh setup | check" ;;
esac
