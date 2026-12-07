#!/usr/bin/env bash
# The template's agent run, one part per call (docs/ONCALL.md, "Agent runs in a project"): the composite actions
# .github/actions/agent-run (investigate, send, failure, stage) and .github/actions/chat-language (language) run it as
# steps of a project's own job, and the reusable workflows agent-run.yml / chat-language.yml wrap the same actions in a
# job of their own. Run from the root of the project's checkout. Everything of the template it runs (the CLIs,
# run-agent.sh, the prompt, the settings) comes from the template this script is in (the action's own copy at the
# pinned ref, github.action_path), never from the project's repository.
#
#   language     the owner's chat language (/language: state/settings.json of the state bucket): outputs language
#                (en, uk, pl) and name (its English name); oncall/language.txt for the agent when oncall/ exists. No
#                stack (oidc without a role): English, without AWS
#   investigate  keeps the run's settings for the later parts, reads the chat language, places the project's
#                artifacts, decides (oncall/decision); when the report is due, Claude Code investigates (isolated:
#                run-agent.sh) and its transcript goes to the private state bucket. Outputs report, investigated,
#                language. No stack: skipped with a notice (report=false)
#   send         the report message (oncall/message.txt) to the owner's chat
#   failure      the notice that the run broke before its report went out (oncall/failure.txt) to the owner's chat
#   stage        the public artifact `oncall` laid out in $RUNNER_TEMP/oncall-public (agent-run-files.sh stage)
#
# AWS (AGENT_AWS_CREDENTIALS): `oidc` assumes AGENT_AWS_ROLE_ARN (the stack's ci role) with the job's GitHub OIDC token
# (the job needs id-token: write); `runner` uses the credentials the runner already has (a self-hosted runner's role,
# for a project with ci_oidc_enabled = false). Either way they live in this process only.
# The on-call secret (the Claude token, the bot, the chat) is read into this process only, for the commands that need
# it: never into GITHUB_ENV, GITHUB_OUTPUT or a file, so the job's other steps (the project's) never see it.
#
# Env (the actions' inputs): the settings AGENT_AWS_CREDENTIALS, AGENT_AWS_ROLE_ARN, AGENT_AWS_REGION,
# AGENT_ONCALL_SECRET, AGENT_STATE_BUCKET, AGENT_TITLE, AGENT_PUBLIC_FILES, AGENT_ISOLATION_TEST (investigate keeps them
# in $RUNNER_TEMP/agent-run for send, failure and stage, which use their own only when investigate did not run);
# investigate also AGENT_INSTRUCTIONS, AGENT_ARTIFACTS, AGENT_REPORT, AGENT_CLAUDE_CODE (the pinned npm spec),
# GITHUB_TOKEN (the artifacts).
set -euo pipefail

TEMPLATE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
CLI=$TEMPLATE_DIR/scripts/dev-worker/dist/cli
STATE=${RUNNER_TEMP:?}/agent-run
SETTINGS=$STATE/settings.json
RUN_URL=${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}
export RUN_URL

fail() {
  echo "::error::agent run: $1"
  exit 1
}

output() {
  echo "$1" >>"${GITHUB_OUTPUT:-/dev/null}"
}

# The run's settings from this step's inputs (JSON)
own_settings() {
  jq -n \
    --arg credentials "${AGENT_AWS_CREDENTIALS:-oidc}" --arg role "${AGENT_AWS_ROLE_ARN:-}" \
    --arg region "${AGENT_AWS_REGION:-}" --arg secret "${AGENT_ONCALL_SECRET:-}" \
    --arg bucket "${AGENT_STATE_BUCKET:-}" --arg title "${AGENT_TITLE:-}" \
    --arg public "${AGENT_PUBLIC_FILES:-}" --arg isolation "${AGENT_ISOLATION_TEST:-false}" \
    '{credentials: $credentials, role: $role, region: $region, secret: $secret, bucket: $bucket, title: $title,
      public_files: $public, isolation: $isolation}'
}

# The settings: `own` (this step's inputs) or, by default, the ones investigate kept for the later parts (their own
# inputs when investigate did not run in this job)
load_settings() {
  local json
  if [[ ${1:-} != own && -f $SETTINGS ]]; then json=$(cat "$SETTINGS"); else json=$(own_settings); fi
  setting() { jq -r --arg k "$1" '.[$k]' <<<"$json"; }
  MODE=$(setting credentials)
  ROLE=$(setting role)
  REGION=$(setting region)
  SECRET=$(setting secret)
  BUCKET=$(setting bucket)
  ISOLATION=$(setting isolation)
  export TITLE PUBLIC_FILES STATE_BUCKET
  TITLE=$(setting title)
  PUBLIC_FILES=$(setting public_files)
  STATE_BUCKET=$BUCKET
  CHAT_LANGUAGE=$(cat "$STATE/language" 2>/dev/null || true)
  export CHAT_LANGUAGE
  [[ $MODE == oidc || $MODE == runner ]] || fail "aws-credentials is \`$MODE\`: oidc or runner"
  # The CLIs that talk to S3 and Telegram get the integration tests' fakes in the template's isolation test
  FAKES=
  if [[ $ISOLATION == true ]]; then FAKES=${AGENT_RUN_FAKES:?the isolation test fakes are not set up}; fi
}

# A project without a deployed stack: oidc without a role (the runner's credentials need none)
no_stack() {
  [[ $ISOLATION != true && $MODE == oidc && -z $ROLE ]]
}

# AWS credentials for this process: the stack's ci role through GitHub OIDC, or the runner's own
aws_credentials() {
  [[ $ISOLATION != true ]] || return 0
  local region=${REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-}}} token creds
  if [[ -n $region ]]; then export AWS_REGION=$region AWS_DEFAULT_REGION=$region; fi
  if [[ $MODE == runner ]]; then
    [[ -z $ROLE ]] || fail "aws-credentials: runner uses the runner's credentials: leave aws-role-arn empty"
    # The ci role is trusted for main only, never a pull request: the runner's credentials are never handed to one
    case ${GITHUB_EVENT_NAME:-} in
      pull_request | pull_request_target) fail "aws-credentials: runner does not run for a pull request" ;;
    esac
  else
    [[ -n ${ACTIONS_ID_TOKEN_REQUEST_URL:-} && -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]] ||
      fail "no GitHub OIDC token: the job needs permissions id-token: write"
    [[ -n $region ]] || fail "aws-region is not set"
    token=$(curl -fsS --retry 3 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
      "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq -r '.value // empty')
    [[ -n $token ]] || fail "GitHub gave no OIDC token"
    echo "::add-mask::$token"
    creds=$(aws sts assume-role-with-web-identity --role-arn "$ROLE" \
      --role-session-name "agent-run-${GITHUB_RUN_ID:-local}" --web-identity-token "$token" \
      --query Credentials --output json)
    unset AWS_PROFILE
    AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"$creds")
    AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"$creds")
    AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"$creds")
    echo "::add-mask::$AWS_SECRET_ACCESS_KEY"
    echo "::add-mask::$AWS_SESSION_TOKEN"
    export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  fi
  echo "agent run: AWS as $(aws sts get-caller-identity --query Arn --output text) ($MODE)"
}

# The on-call secret's values, exported to this process only (masked in the log)
load_secret() {
  local json key value
  if [[ $ISOLATION == true ]]; then
    json=$(cat "${INTEGRATION_ROOT:?}/oncall-secret.json")
  else
    [[ -n $SECRET ]] || fail "oncall-secret is not set"
    json=$(aws secretsmanager get-secret-value --secret-id "$SECRET" --query SecretString --output text)
  fi
  for key in claude_code_oauth_token telegram_bot_token telegram_chat_id; do
    value=$(jq -r --arg k "$key" '.[$k] // empty' <<<"$json")
    if [[ -n $value ]]; then echo "::add-mask::$value"; fi
    export "${key^^}=$value"
  done
}

# The template's CLIs, built once per job in the template's copy
build() {
  if [[ ! -f $CLI/oncall-report.js ]]; then
    echo "agent run: the template at $(git -C "$TEMPLATE_DIR" rev-parse HEAD 2>/dev/null || echo "$TEMPLATE_DIR")"
    npm ci --prefix "$TEMPLATE_DIR/scripts/dev-worker" --no-audit --no-fund
    npm run build --prefix "$TEMPLATE_DIR/scripts/dev-worker"
  fi
}

read_language() {
  local out
  out=$(mktemp)
  GITHUB_OUTPUT=$out NODE_OPTIONS=$FAKES node "$CLI/oncall-report.js" language
  cat "$out" >>"${GITHUB_OUTPUT:-/dev/null}"
  CHAT_LANGUAGE=$(sed -n 's/^language=//p' "$out")
  rm -f "$out"
  mkdir -p "$STATE"
  printf '%s' "$CHAT_LANGUAGE" >"$STATE/language"
}

language() {
  load_settings own
  if no_stack; then
    echo "agent run: no aws-role-arn (no stack): English"
    output language=en
    output name=English
    return
  fi
  aws_credentials
  build
  read_language
}

investigate() {
  mkdir -p "$STATE"
  own_settings >"$SETTINGS"
  rm -f "$STATE/language"
  load_settings
  if no_stack; then
    echo "::notice::Skipped: no aws-role-arn (the stack's ci role, docs/SETUP.md, step 7; or aws-credentials: runner)"
    output report=false
    output investigated=skipped
    output language=en
    return
  fi
  aws_credentials
  build
  mkdir -p oncall
  read_language
  if [[ -n ${AGENT_ARTIFACTS:-} ]]; then
    ARTIFACTS=$AGENT_ARTIFACTS bash "$TEMPLATE_DIR/scripts/oncall/agent-run-files.sh" place
  fi
  local decision report
  decision=$(mktemp)
  GITHUB_OUTPUT=$decision REPORT_MODE=${AGENT_REPORT:-decision} node "$CLI/oncall-report.js" decide
  report=$(sed -n 's/^report=//p' "$decision")
  rm -f "$decision"
  output "report=$report"
  if [[ $report != true ]]; then
    output investigated=skipped
    return
  fi

  # Claude Code, read-only, as its own Linux user with only its Claude token (through a proxy), a copy of the
  # repository and the inputs, read-only tools, no network or shell (run-agent.sh; docs/ONCALL.md, "Agent isolation")
  load_secret
  local status=0
  node "$CLI/oncall-report.js" prompt "$TEMPLATE_DIR/scripts/oncall/agent-prompt.md" "${AGENT_INSTRUCTIONS:?}" \
    "$RUNNER_TEMP/agent-prompt.md"
  set +e
  bash "$TEMPLATE_DIR/scripts/oncall/run-agent.sh" "${AGENT_CLAUDE_CODE:?}" "$RUNNER_TEMP/agent-prompt.md" \
    oncall/claude-transcript.jsonl 2>&1 | tee "$RUNNER_TEMP/run-agent.log"
  status=${PIPESTATUS[0]}
  set -e
  # Secret values out of its output first, whatever happened; then its final answer is the report (a failed
  # investigation leaves the message its fallback: the project's raw results)
  if [[ -f oncall/claude-transcript.jsonl ]]; then
    node "$CLI/oncall-scrub-secrets.js" oncall/claude-transcript.jsonl
    node "$CLI/oncall-transcript.js" oncall/claude-transcript.jsonl oncall/report.txt
  fi
  if ((status == 0)); then output investigated=success; else
    echo "::warning::agent run: the investigation failed (exit $status): the message falls back to the raw results"
    output investigated=failure
  fi

  # The transcript in the private state bucket: tool results hold whole files and logs, and a project repository is
  # public, so it is never an artifact. Best effort: the report still goes out
  if [[ -s oncall/claude-transcript.jsonl ]]; then
    NODE_OPTIONS=$FAKES node "$CLI/oncall-s3-put.js" oncall/claude-transcript.jsonl \
      "${GITHUB_RUN_ID:?}/claude-transcript.jsonl" ||
      echo "::warning::agent run: the transcript did not reach the state bucket"
  fi
}

send() {
  load_settings
  aws_credentials
  build
  load_secret
  node "$CLI/oncall-report.js" message
  NODE_OPTIONS=$FAKES node "$CLI/oncall-telegram-send.js" oncall/message.txt
}

failure() {
  load_settings
  build
  mkdir -p oncall
  # English when the language was never read
  node "$CLI/oncall-report.js" failure oncall/failure.txt
  aws_credentials
  load_secret
  NODE_OPTIONS=$FAKES node "$CLI/oncall-telegram-send.js" oncall/failure.txt
}

stage() {
  load_settings
  bash "$TEMPLATE_DIR/scripts/oncall/agent-run-files.sh" stage "$RUNNER_TEMP/oncall-public"
}

case "${1:-}" in
  language) language ;;
  investigate) investigate ;;
  send) send ;;
  failure) failure ;;
  stage) stage ;;
  *) fail "usage: agent-run.sh language | investigate | send | failure | stage" ;;
esac
