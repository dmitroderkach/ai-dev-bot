#!/usr/bin/env bash
# The worker end to end with the real Claude (docs/ONCALL.md, "Claude Code updates"): the bundled worker
# (scripts/dev-worker/dist/lanes/worker/main.js, `npm run build` first) answers a queued message through Claude Code
# and its token proxy, and saves the session with its transcript on SIGTERM. Everything else is faked by the integration
# tests' fakes (scripts/dev-worker/tests/fakes: Telegram, S3 and SQS through the AWS SDK and the aws CLI, git, npm,
# tar), with the real Agent SDK (INTEGRATION_REAL_CLAUDE=1). Needs CLAUDE_CODE_OAUTH_TOKEN; prints ok / FAIL lines.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORKER_DIR="$ROOT/scripts/dev-worker"
FAKES="$WORKER_DIR/tests/fakes"
ENTRY="$WORKER_DIR/dist/lanes/worker/main.js"
[ -f "$ENTRY" ] || { echo "FAIL $ENTRY is missing: npm run build --prefix scripts/dev-worker"; exit 1; }

export INTEGRATION_ROOT="$(mktemp -d)"
QUEUE=e2e-worker-queue.fifo
mkdir -p "$INTEGRATION_ROOT/home/project/.git" "$INTEGRATION_ROOT/s3/state" "$INTEGRATION_ROOT/sqs/$QUEUE"
echo '{"sessionId":null}' > "$INTEGRATION_ROOT/s3/state/meta.json"
echo "{\"text\":\"Reply with exactly: worker-ok\",\"date\":$(date +%s)}" > "$INTEGRATION_ROOT/sqs/$QUEUE/001.json"

env -u CLAUDE_USER -u CLAUDE_HOME -u CLAUDE_CONFIG_DIR HOME="$INTEGRATION_ROOT/home" PATH="$FAKES/bin:$PATH" INTEGRATION_REAL_CLAUDE=1 NODE_OPTIONS="--import $FAKES/preload.mjs" \
  AWS_REGION=eu-central-1 AWS_ACCESS_KEY_ID=e2e AWS_SECRET_ACCESS_KEY=e2e STATE_BUCKET=b \
  QUEUE_URL="https://sqs.eu-central-1.amazonaws.com/000000000000/$QUEUE" TELEGRAM_BOT_TOKEN=x TELEGRAM_CHAT_ID=1 \
  UP_AT=0 CLAUDE_MODEL=haiku GITHUB_REPO=example/project \
  node "$ENTRY" > "$INTEGRATION_ROOT/worker.log" 2>&1 &
WORKER=$!
EVENTS="$INTEGRATION_ROOT/events.jsonl"

fail() {
  echo "FAIL $1"
  tail -40 "$INTEGRATION_ROOT/worker.log" || true
  kill "$WORKER" 2>/dev/null || true
  exit 1
}

for _ in $(seq 1 180); do
  grep -q 'worker-ok' "$EVENTS" 2>/dev/null && break
  kill -0 "$WORKER" 2>/dev/null || fail "the worker exited"
  sleep 1
done
grep -q 'worker-ok' "$EVENTS" || fail "no answer from Claude within 3 minutes"
echo "ok   the worker answered a message through Claude"
grep -q 'claude token proxy on' "$INTEGRATION_ROOT/worker.log" || fail "the Claude token proxy did not start"
echo "ok   Claude answered through the token proxy"

kill -TERM "$WORKER"
for _ in $(seq 1 60); do
  grep -q 'saved: session=' "$INTEGRATION_ROOT/worker.log" && break
  sleep 1
done
grep -q 'saved: session=' "$INTEGRATION_ROOT/worker.log" || fail "no save on SIGTERM"
SESSION="$(grep -o 'saved: session=[^ "]*' "$INTEGRATION_ROOT/worker.log" | tail -1 | cut -d= -f2)"
[ -n "$SESSION" ] && [ "$SESSION" != null ] || fail "the save has no session id"
ls "$INTEGRATION_ROOT/s3/transcripts/"*/"$SESSION.jsonl" >/dev/null 2>&1 || fail "no transcript under transcripts/"
echo "ok   SIGTERM saved the session ($SESSION) and its transcript"
wait "$WORKER" 2>/dev/null || true
