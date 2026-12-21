# Integration tests

Characterization tests of the two lanes of the dev worker (the plan "Refactor of the dev worker", step 2): what the worker (the ECS task) and the fast lane (the Lambda) do for a scripted conversation, recorded from the code as it is and replayed against the code after a change. A refactor must leave every fixture unchanged; a change of a fixture is a change of behaviour and needs the owner.

## How a scenario runs

- The lane runs as a **real process** (`node <entry>`), with `tests/fakes/preload.mjs` preloaded through `NODE_OPTIONS`:
  - `loader.mjs` resolves the external SDKs to fakes: `@anthropic-ai/claude-agent-sdk` (a scripted Claude session, `claude-agent-sdk.mjs`), `@aws-sdk/client-s3` / `-sqs` / `-lambda` / `-secrets-manager` / `-transcribe` (a batch job that ends at once, its audio read from the bucket fake, its text from `transcribe.json`);
  - `fetch.mjs` answers the Telegram Bot API (and file downloads), GitHub, Google (OAuth, Gemini speech, Text-to-Speech, Pub/Sub), Open-Meteo's geocoder (`geocoding.json`: language → places) and a Transcribe job's transcript file; other hosts fail loudly, local addresses (the worker's token proxy) pass. `google.json` may make Gemini's transcription fail (`transcriptStatus`, e.g. 503) or run away (`finishReason: MAX_TOKENS`), which sends the voice message to the Transcribe fallback; `telegram.json` (`{ "failures": [{ "method", "text", "status", "times", "retryAfter" }] }`) makes Telegram fail the first `times` calls of a method whose text matches: 502 (unavailable) or 429 (flood control with `retry_after`), recorded with `failed: <status>`;
  - `processes.mjs` records each child process the lane starts and ends (`process-start` / `process-end`, not in the record);
  - the fakes and `run-fast-lane.mjs` stay plain `.mjs`: Node loads them into the lane process under test, which has no TypeScript loader (the lane itself is the bundled `dist/`);
  - `bin/` is first on `PATH`: a fake `aws` CLI (S3 and the worker's queue; it runs without the preload, which it does not need), a fake `gh` (`gh.json`: `api` answers by path, `artifacts` by run id for `gh run download`; an empty list otherwise), and `git`, `npm`, `tar` stubs.
- Everything lives in one temporary directory per scenario (`INTEGRATION_ROOT`): the bucket (`s3/`, shared by the SDK fake and the CLI fake), the queues (`sqs/<queue>/`, one JSON file per message), the scripted Claude (`claude.json`), canned answers (`github.json`, `gh.json`, `google.json`, `geocoding.json`, `transcribe.json`, `lambda.json`, `telegram-files/`), and `events.jsonl`, where every fake records what the process did.
- The harness (`harness.ts`) drives the lane only through its public boundaries: the worker through its queue (the owner's messages, button presses, control messages from the fast lane) and SIGTERM; the fast lane through its Lambda handler (`run-fast-lane.mjs`) and its queue.
- Waiting: the harness waits for recorded events (a Bot API call, a Claude call, the process's exit), never for a fixed time. `settle()` waits until nothing new was recorded for a short quiet time (400 ms) and no child process of the lane runs. The lanes' timers are shortened through env knobs read via `Config` (production keeps the defaults): `STATUS_DEBOUNCE_MS` (the pinned status redraw, 3 s), `PROGRESS_DEBOUNCE_MS` (the worker's progress record, 2 s), `LIMITS_CHECK_MS` (the worker's idle check, 10 s), all 100 ms here; the fast lane's `IDLE_SECONDS` is 1 (a button press of a scenario reaches its queue well within that); the idle-stop scenario uses `IDLE_TIMEOUT_SECONDS=1`, the plan limit scenarios `LIMIT_RESUME_MARGIN_SECONDS=0` (the continuation right at the reset) or, where the worker stops before the reset, `600` (the stop surely comes first; a second worker then takes the scheduled continuation, started as dev-bot starts it, with `UP_AT` at the hand-over), the periodic-save scenario `PERIODIC_SAVE_MS=2500` (the save during a long turn, 5 min) and then kills the worker (SIGKILL: no stop of its own).
- Parallelism (`vitest.config.ts`): test files run in parallel forks, and the scenarios of an integration file run concurrently (`describe.concurrent`, at most `maxConcurrency` at once): each has its own directory, its own lane process and nothing shared. `workflow-language.test.ts` stays sequential (its tests share the `beforeEach` world).
- The record (`IntegrationWorld.record()`): the Bot API calls in order (typing indicators and intermediate redraws of the pinned status left out: they depend on timers), the Claude calls (options, prompts, permission decisions, control calls), dev-bot invokes, other outbound calls (GitHub, Google, the geocoder, Transcribe, …), the bucket afterwards and the set of keys written. Times, ids, durations, temporary paths and generated callback ids are replaced by placeholders (`normalize`); a scenario adds its own for what only its texts show (`RecordOptions.replace`, e.g. a date in the owner's locale or a plan limit's weekday).
- The owner chat's menu: before a fast lane invocation the harness seeds the record of the menu set last (`fast-lane/chat-menu.json`) as the current one, as a running stack has it, and keeps it out of the record, so a scenario shows no menu call; the `chat-menu-*` scenarios turn it off (`seedChatMenu: false`). The worker's working copy (`home/<repository>/.git`) is made for the scenario's `GITHUB_REPO` (the template's own repository: the `/simlimit` scenarios).
- Ordering two lanes: `s3-pauses.json` in the scenario's directory (`{ "<key prefix>": "<release file>" }`) holds a put of such a key in the S3 fake (recorded as `put-paused`) until the scenario writes the release file, so the other lane acts at that exact point (e.g. `limit-cancel-at-stop`: "✖️ Don't continue" pressed while the stopping worker writes its scheduled task).

## Chat language

The scenarios run in the default chat language, English. The "in Ukrainian" runs (`describe(… in Ukrainian)`) repeat the main scenarios with `state/settings.json` seeded as `{"shared":{"language":"uk"}}`; their fixtures are under `fixtures/<lane>/uk/` and carry the Ukrainian catalogue's texts. The owner's messages and the scripted Claude's answers are test input and stay as they are in both.

The workflows' CLIs (`workflow-language.test.ts`) run the same way, as bundled processes against the S3 fake: their chat language comes from `state/settings.json`; `s3-failures.json` in the scenario's directory scripts a key's read failure (`{ "<key>": { "name", "status" } }`).

## The clock

A record must not depend on when the tests run: the time of day, the date, summer or winter time. So the scenarios never see the wall clock. `clock.ts` pins "now" to an instant (`CLOCKS`, picked by `INTEGRATION_CLOCK`, `morning` by default: Monday 09:40 in the owner's zone, Europe/Warsaw); the harness installs it in the test's own process (a message's date, a seeded reset, Claude Code's limit text) and passes it to every lane process it starts, where `fakes/clock.mjs` (preloaded) does the same. `Date` then counts on from the pinned instant at its real pace (the lanes' timers, debounces and the waits for a reset still work), one timeline for the test file and its lanes. Without the clock, a plan limit's continuation line, "… after the reset (at 11:00)", gains a weekday ("at Sun 00:00") once the reset falls on another day in the owner's zone, so those scenarios failed every evening.

The time-of-day guard (`npm run test:time-of-day`, part of `npm test`): the scenarios tagged `time-of-day` (`TIME_OF_DAY_SCENARIO`: their record depends on the time of day) run again at the `late-evening` clock, Saturday 22:40 in the owner's zone, the night the clocks go back (the 5-hour reset falls on Sunday, the weekly one after the change), against their own fixtures under `fixtures/<lane>/late-evening/`, which differ from the default ones only by that weekday. A lane or a fake that read the wall clock past the pinned one would fail one of the two runs at any time of day. A new scenario whose texts change with the time of day takes the tag and records both fixtures.

## The scripted Claude

`claude.json`: `{ "sessionId", "turns": [{ "match": "<regex on the prompt>", "steps": [...] }], "contextUsage" }`. Steps: `{ "text" }`, `{ "tool", "input", "result" }` (runs without asking), `{ "ask", "input" }` (through `canUseTool`: questions, permission prompts, `ExitPlanMode`), `{ "mcp", "input" }` (one of the lane's own MCP tools, e.g. `hand_over`), `{ "system": {…} }` / `{ "message": {…} }` (raw stream messages), `{ "waitFor": "interrupt" }`, `{ "throw" }` (the Claude Code process fails), `{ "result" }` (with `isError`: e.g. a plan limit's or an API error's result), `{ "planLimit": { "resetsIn", "type", "endTurn" } }` (a request the plan refused, as Claude Code 2.1.33x reports it: its synthetic message with the exact reset `resetsIn` seconds after the turn started, then the refused result, at once with `endTurn` so that more steps can follow, e.g. a turn Claude Code starts by itself for a background task's notification), `{ "endTurn": true }` (the turn's result, its last text, at once: the steps after it are a turn Claude Code starts by itself). A prompt with no matching turn gets "golden ok". `interrupt()` acts as Claude Code's: without the session's `perTaskStopAffordance` it also stops the running background tasks (a `task_notification` `stopped` each).

A prompt over 4,000 characters (a part of a large text for the analyst) is recorded by its first 600 and its length.

## Commands

```bash
cd scripts/dev-worker
npm run test:integration                       # replay every scenario against the fixtures
INTEGRATION_UPDATE=1 npm run test:integration       # record the fixtures from the code under test
npm run test:time-of-day                       # the time-of-day guard: the tagged scenarios at the late-evening clock
INTEGRATION_UPDATE=1 npm run test:time-of-day       # record their late-evening fixtures
INTEGRATION_KEEP=1 npx vitest run tests/worker.test.ts -t …  # keep the scenario's directory (its path is in the failure)
# Against the refactored entry points:
INTEGRATION_WORKER_ENTRY=../dist/lanes/worker/main.js INTEGRATION_FAST_LANE_ENTRY=../dist/lanes/fast-lane/handler.js npm run test:integration
```

On CI a missing fixture fails the run (no silent recording).
