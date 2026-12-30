/**
 * Integration tests of the worker (the ECS task): each starts the worker process against the fakes, drives it through
 * its queue (the owner's messages, button presses, control messages from the fast lane) and SIGTERM, and compares the
 * normalized record (Bot API calls, Claude calls, the state bucket afterwards) with its fixture. INTEGRATION_UPDATE=1
 * records the fixtures from the code under test (tests/README.md).
 */
import type { ChildProcess } from 'node:child_process';
import { existsSync, rmSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TIME_OF_DAY_TAG } from './clock';
import { fixture } from './fixture';
import { claudeLimitText, IntegrationWorld, nowSeconds } from './harness';
import { TURN_STEPS } from '../src/constants/turnSteps';
import type { ProjectRecord } from '../src/types/projects';
import type { TurnStepsRecord } from '../src/types/turnSteps';
import type { IntegrationEvent, RecordOptions } from './types';

/** The worker's start line, in English (the default) or Ukrainian (the scenarios run in that chat language). */
const READY = /The worker is ready|Робочий воркер готовий/;
/** The chat language of the "in Ukrainian" runs (state/settings.json, as Settings.ts reads it). */
const UK_SETTINGS = { 'state/settings.json': { shared: { language: 'uk' } } };
const SCENARIO_TIMEOUT_MS = 90_000;
/**
 * A scenario whose record depends on the time of day (a plan limit's reset later today or on another day there): the
 * time-of-day guard replays it at the late-evening clock (tests/clock.ts).
 */
const TIME_OF_DAY_SCENARIO = { tags: [TIME_OF_DAY_TAG], timeout: SCENARIO_TIMEOUT_MS };
const WAIT_MS = 30_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** The versions of the status's bottom line: the applied stack, the image published last, this worker's older one. */
const APPLIED_PLATFORM = 'v1.0.0-rc.11';
const PUBLISHED_IMAGE = 'v1.0.0-rc.11';
const RUNNING_WORKER = 'v1.0.0-rc.9';
const IDLE_SECONDS = '1';
/** The idle stop: the idle time, then the next idle check (LIMITS_CHECK_MS, shortened by the harness) and the save. */
const IDLE_STOP_WAIT_MS = 20_000;

/** Telegram failing the answer (tests/fakes/fetch.mjs, telegram.json): unavailable, or its flood control. */
const ANSWER_CI = 'CI is green.';
const TELEGRAM_UNAVAILABLE = 502;
const TELEGRAM_FLOOD_CONTROL = 429;
const RETRY_AFTER_SECONDS = 1;
/** A subagent history longer than a view replays (WORKER.AGENT_REPLAY_ENTRIES). */
const SUBAGENT_HISTORY_ENTRIES = 25;
/** The attempts of one call (HttpClient's HTTP.ATTEMPTS). */
const HTTP_ATTEMPTS = 3;
/** How many times the answer was sent (failed or not). */
const answersSent = (events: IntegrationEvent[]): number =>
  events.filter(
    (e) =>
      e.kind === 'telegram' &&
      e.method === 'sendMessage' &&
      String((e.body as Record<string, unknown> | undefined)?.text ?? '').includes(ANSWER_CI)
  ).length;

/** A seeded project directory of Claude Code's transcripts (as the worker saves them). */
const TRANSCRIPTS_DIR = 'transcripts/-home-worker-example-project';

interface WorkerScenario {
  /** State bucket objects before the start (key → JSON or text). */
  seed?: Record<string, unknown>;
  /** The scripted Claude (tests/fakes/claude-agent-sdk.mjs). */
  claude?: Record<string, unknown>;
  google?: Record<string, unknown>;
  files?: Record<string, string>;
  /** Other canned answers of the fakes, as files of the scenario (gh.json, geocoding.json, transcribe.json). */
  canned?: Record<string, unknown>;
  env?: Record<string, string>;
  record?: RecordOptions;
  /** Drive the running worker; resolve when the scenario is done (SIGTERM follows unless it exited). */
  drive: (world: IntegrationWorld, worker: ChildProcess) => Promise<void>;
}

/** The template's own stack (GITHUB_REPO, in another case than LIMIT_SIMULATION's): it has the limit simulation. */
const TEMPLATE_STACK = { GITHUB_REPO: 'DmitroDerkach/AI-Dev-Bot' };
/** The hash of the menu set last (fast-lane/chat-menu.json): a placeholder (it follows the menu's texts). */
const MENU_HASH: [RegExp, string] = [/\b[0-9a-f]{64}\b/g, '<menu-hash>'];

const message = (text: string, extra: Record<string, unknown> = {}) => ({
  text,
  attachments: [],
  date: nowSeconds(),
  message_id: 100,
  ...extra,
});

/** Claude was told of a chat language change at once, in a quiet turn (its reply is not posted), and it ended. */
async function languageNoteTaken(world: IntegrationWorld, worker: ChildProcess): Promise<void> {
  await world.waitFor(
    'the language note',
    (events) =>
      events.some(
        (e) => e.kind === 'claude-prompt' && /switched the chat language/.test(String(e.text))
      ),
    { process: worker }
  );
  await world.settle();
}

const SCENARIO_MESSAGE: WorkerScenario = {
  claude: { turns: [{ match: 'привіт', steps: [{ text: 'Привіт! Я тут.' }] }] },
  drive: async (world, worker) => {
    world.enqueueWorker(message('привіт'));
    await world.waitForTelegram('sendMessage', /Привіт! Я тут/, { process: worker });
  },
};

const SCENARIO_VOICE: WorkerScenario = {
  google: { transcript: 'Як справи з релізом?' },
  files: { 'voice-1': 'OggS-golden-voice' },
  claude: {
    turns: [
      {
        match: 'Як справи з релізом',
        steps: [{ text: 'Реліз готовий.\n\n<voice>Реліз готовий, усе зелене.</voice>' }],
      },
    ],
  },
  drive: async (world, worker) => {
    world.enqueueWorker(
      message('', {
        attachments: [{ kind: 'voice', file_id: 'voice-1', mime_type: 'audio/ogg', duration: 3 }],
      })
    );
    await world.waitFor(
      'a voice reply',
      (events) => events.some((e) => e.kind === 'telegram' && e.method === 'sendVoice'),
      { process: worker }
    );
  },
};

/** The file a scripted turn waits for before it answers (the owner's second message is queued by then). */
const ANSWER_RELEASE = 'release-answer';
/** The file the step details' turn waits for (its first steps are recorded by then). */
const STEPS_RELEASE = 'release-steps';
const S3_DENIED = { name: 'AccessDenied', status: 403 };
const VOICE_ANSWER_ONE = 'The release is ready.';
const VOICE_ANSWER_TWO = 'The checks are green too.';
const voiceMessage = (file: string) =>
  message('', {
    attachments: [{ kind: 'voice', file_id: file, mime_type: 'audio/ogg', duration: 3 }],
  });
const spokenAnswer = (text: string) => ({ text: `${text}\n\n<voice>${text}</voice>` });
const voicesSent = (events: IntegrationEvent[]): number =>
  events.filter((e) => e.kind === 'telegram' && e.method === 'sendVoice').length;

/**
 * A voice message, then `second` while Claude still works on the first: `steps` are the first turn's steps once both
 * are delivered, `voices` how many voice replies the owner gets, the last answer is VOICE_ANSWER_TWO.
 */
const voiceThenMessage = (
  steps: Record<string, unknown>[],
  second: Record<string, unknown>,
  voices: number
): WorkerScenario => ({
  google: { transcript: 'How is the release?' },
  files: { 'voice-1': 'OggS-golden-voice-1', 'voice-2': 'OggS-golden-voice-2' },
  claude: {
    turns: [
      { match: 'How is the release', steps: [{ waitFor: ANSWER_RELEASE }, ...steps] },
      { match: 'New message from the owner', steps: [spokenAnswer(VOICE_ANSWER_TWO)] },
    ],
  },
  drive: async (world, worker) => {
    world.enqueueWorker(voiceMessage('voice-1'));
    await world.waitFor(
      'the first prompt',
      (events) => events.some((e) => e.kind === 'claude-prompt'),
      { process: worker }
    );
    world.enqueueWorker(second);
    await world.waitForTelegram('sendMessage', /Passed on at once/, { process: worker });
    world.writeJson(ANSWER_RELEASE, {});
    await world.waitForTelegram('sendMessage', new RegExp(VOICE_ANSWER_TWO), { process: worker });
    await world.waitFor('the voice replies', (events) => voicesSent(events) >= voices, {
      process: worker,
    });
  },
});

const SCENARIO_QUESTION: WorkerScenario = {
  claude: {
    turns: [
      {
        match: 'вибери',
        steps: [
          {
            ask: 'AskUserQuestion',
            input: {
              questions: [
                {
                  question: 'Яку базу даних беремо?',
                  header: 'База',
                  multiSelect: false,
                  options: [
                    { label: 'Postgres', description: 'Надійно' },
                    { label: 'SQLite', description: 'Просто' },
                  ],
                },
              ],
            },
          },
          { text: 'Беремо обрану базу.' },
        ],
      },
    ],
  },
  drive: async (world, worker) => {
    world.enqueueWorker(message('вибери базу'));
    await world.waitAndPress(/Postgres/, 'worker', { process: worker });
    await world.waitForTelegram('sendMessage', /Беремо обрану базу/, { process: worker });
  },
};

const SCENARIO_REPORT_COMMANDS: WorkerScenario = {
  drive: async (world, worker) => {
    for (const command of [
      '/agents',
      '/context',
      '/status',
      '/plans',
      '/scheduled',
      '/background',
    ]) {
      world.enqueueWorker(message(command));
      await world.settle();
    }
    expect(worker.exitCode).toBeNull();
  },
};

/** An on-call run that sent its report to the chat an hour ago (tests/fakes/bin/gh answers the API and the download). */
const ONCALL_RUN = 9001;
const REPO_API = 'repos/example-owner/example-project/actions';
const ONCALL_GH = {
  api: {
    [`${REPO_API}/workflows/oncall.yml/runs`]: {
      workflow_runs: [
        {
          id: ONCALL_RUN,
          html_url: `https://github.com/example-owner/example-project/actions/runs/${ONCALL_RUN}`,
          updated_at: new Date(Date.now() - 3_600_000).toISOString(),
        },
      ],
    },
    [`${REPO_API}/runs/${ONCALL_RUN}/jobs`]: {
      jobs: [
        {
          steps: [
            { name: 'Run the checks', conclusion: 'success' },
            { name: 'Send to Telegram', conclusion: 'success' },
          ],
        },
      ],
    },
  },
  artifacts: {
    [ONCALL_RUN]: {
      'message.txt': '🔴 On-call: the nightly e2e of the checkout flow failed (2 of 40).',
      'report.txt': 'e2e: checkout.spec.ts failed twice: timeout on the payment step.',
    },
  },
};
/** The date of a time in the owner's locale (en-GB: 06/12/2026), not one of normalize()'s placeholders. */
const LOCALE_DATE: [RegExp, string] = [/\d{2}\/\d{2}\/\d{4}/g, '<date>'];
/** A day and month as /scheduled lists a task (07/12): it follows the day the scenario runs. */
const DAY_MONTH: [RegExp, string] = [/\d{2}\/\d{2}(?!\d)/g, '<dd/mm>'];
/** A plan limit's reset: the weekday and the time left ("Sun 19:44 (in 2h00m)"). */
const RESET_TEXT: [RegExp, string][] = [
  [/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/g, '<weekday>'],
  [/\d+h\d{2}m/g, '<until>'],
];
const HOUR_SECONDS = 3600;
/** The weekly limit's reset in the plan-limit scenarios: three days ahead (the text then names the date). */
const WEEKLY_RESET_HOURS = 72;
/** Springfields of Open-Meteo's answer: similar sizes in two time zones, so the owner picks one. */
const SPRINGFIELDS = [
  {
    id: 4250542,
    name: 'Springfield',
    admin1: 'Illinois',
    country: 'United States',
    timezone: 'America/Chicago',
    population: 114394,
  },
  {
    id: 4409896,
    name: 'Springfield',
    admin1: 'Missouri',
    country: 'United States',
    timezone: 'America/Chicago',
    population: 169176,
  },
  {
    id: 4951788,
    name: 'Springfield',
    admin1: 'Massachusetts',
    country: 'United States',
    timezone: 'America/New_York',
    population: 155929,
  },
];
/** The plan limit scenarios: the continuation right at the reset (production waits 15 s more). */
const LIMIT_KNOBS = { LIMIT_RESUME_MARGIN_SECONDS: '0' };
/**
 * The scenarios of a worker that stops before the reset: its own continuation far after the reset (10 min), so the
 * stop surely comes first, whatever the machine's speed.
 */
const STOP_FIRST_KNOBS = { LIMIT_RESUME_MARGIN_SECONDS: '600' };
/** A short limit: it resets 2 s after the refusal (well before the worker's idle stop). */
const SHORT_LIMIT = { resetsIn: 2 };
/**
 * A short limit whose refused turn is followed by a refused notification turn: it resets 4 s after the turn's start (the
 * fake counts from the start, floored to the second), so the notification's turn comes before the reset also on a busy
 * machine (2 s left it after the reset under load: a "⏳" more).
 */
const SHORT_BACKGROUND_LIMIT = { resetsIn: 4 };
/**
 * A limit the worker sleeps through on its idle stop (1 s): it resets 8 s after the refusal, so the fast lane, started
 * after the stop, still queues the owner's message.
 */
const SLEPT_THROUGH_LIMIT = { resetsIn: 8 };
/** A limit the owner stops the worker in (/down): it resets 4 s after the refusal, after the queued message. */
const DOWN_LIMIT = { resetsIn: 4 };
/** dev-bot's text of the due scheduled task that continues the interrupted task (as the fast lane hands it over). */
const SCHEDULED_CONTINUATION_TEXT =
  "[Scheduled task: the owner set it …; it is due now. Do it as if the owner had just written it.]\n\n↪️ Continue the task Claude's limit interrupted (with the messages queued meanwhile)";
/** The scenarios with a second run: the reset, and the restored session's date in its ready line. */
const RESTORED_RUN_TEXT: [RegExp, string][] = [...RESET_TEXT, LOCALE_DATE];
/** The worker's stop notice (src/i18n/en/worker.ts worker.fallingAsleep). */
const STOP_NOTICE = 'going to sleep';
const FIVE_HOUR_RESET_HOURS = 2;
/** The weekly limit, three days ahead. */
const WEEKLY_LIMIT = { resetsIn: WEEKLY_RESET_HOURS * HOUR_SECONDS, type: 'seven_day' };
const MINUTE_SECONDS = 60;
/** The continuation record both lanes share (src/constants/limits.ts LIMIT_CONTINUATION.KEY). */
const LIMIT_KEY = 'fast-lane/limit-continuation.json';
/** The id of the scheduled task of a seeded continuation. */
const CONTINUATION_TASK = '20261207T020000-4242';
/** The reset of a seeded continuation whose limit is over (two minutes ago). */
const PAST_RESET = nowSeconds() - 2 * MINUTE_SECONDS;
/** The chat message of the worker's limit line a seeded press comes from. */
const LIMIT_LINE_MESSAGE_ID = 42;
/** The fake S3's scripted pauses (tests/fakes/client-s3.mjs) and the file that releases the stop's task write. */
const S3_PAUSES = 's3-pauses.json';
const STOP_TASK_RELEASE = 'release-stop-task';
/** The note that starts the continuation (src/lanes/worker/session/MessageDelivery.ts), as a pattern of the fake. */
const CONTINUE_NOTE = 'The plan limit has reset';
/** The note that continues a refused turn Claude started itself for background results (MessageDelivery.ts). */
const BACKGROUND_CONTINUE_NOTE = 'started by the background task notifications below';
/** Two tool steps of the owner's task before the limit refuses its next request. */
const REPORT_STEPS = [
  { tool: 'Bash', input: { command: 'npm run report', description: 'Report' }, result: 'ok' },
  { tool: 'Read', input: { file_path: 'report.md' }, result: '# Report' },
];
/** A long build and the tests started in the background. */
const TWO_BACKGROUND_TASKS = [
  {
    tool: 'Bash',
    input: { command: 'npm run build', run_in_background: true, description: 'Long build' },
    result: 'Command running in background with ID: bg-1',
  },
  {
    tool: 'Bash',
    input: { command: 'npm test', run_in_background: true, description: 'Tests' },
    result: 'Command running in background with ID: bg-2',
  },
  {
    system: {
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 'bg-1', task_type: 'local_bash', description: 'Long build' },
        { task_id: 'bg-2', task_type: 'local_bash', description: 'Tests' },
      ],
    },
  },
];
/** The tests finish while the limit lasts (Claude Code then starts a turn of its own for the notification). */
const TESTS_FINISHED = [
  {
    system: {
      subtype: 'task_notification',
      task_id: 'bg-2',
      status: 'completed',
      summary: 'Background command "Tests" completed (exit code 0)',
    },
  },
  {
    system: {
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'bg-1', task_type: 'local_bash', description: 'Long build' }],
    },
  },
];

/** The scheduled tasks in the state bucket now. */
function scheduledTasks(world: IntegrationWorld): Record<string, unknown>[] {
  return Object.entries(world.s3Snapshot())
    .filter(([key]) => key.startsWith('state/scheduled/'))
    .map(([, value]) => value as Record<string, unknown>);
}

/** The prompts that continued an interrupted task. */
function continuationPrompts(world: IntegrationWorld): IntegrationEvent[] {
  return world
    .events()
    .filter((e) => e.kind === 'claude-prompt' && String(e.text).includes(CONTINUE_NOTE));
}

/** How many "⏳ Working…" lines the worker sent. */
function workingLines(world: IntegrationWorld): number {
  return world
    .events()
    .filter(
      (e) =>
        e.kind === 'telegram' &&
        e.method === 'sendMessage' &&
        /^⏳ (Working|Працюю)…$/.test(String((e.body as Record<string, unknown>)?.text))
    ).length;
}

/** How many messages the lanes sent whose text matches. */
function sentCount(world: IntegrationWorld, pattern: RegExp): number {
  return world
    .telegram()
    .filter((call) => call.method === 'sendMessage' && pattern.test(String(call.body.text ?? '')))
    .length;
}

/** How many messages either lane sent with "✖️ Don't continue" (one per limit episode). */
function limitButtons(world: IntegrationWorld): number {
  return world
    .telegram()
    .filter(
      (call) =>
        call.method === 'sendMessage' &&
        /"f\|+lc:/.test(JSON.stringify(call.body.reply_markup ?? ''))
    ).length;
}

/** The continuation record both lanes share, now. */
function continuationRecord(world: IntegrationWorld): Record<string, number | string | null> {
  return world.s3Snapshot()[LIMIT_KEY] as Record<string, number | string | null>;
}

/** A refused turn's continuation while the worker runs: active, continued by the worker itself, no scheduled task. */
function expectActiveWithoutTask(world: IntegrationWorld): void {
  expect(continuationRecord(world)).toMatchObject({ state: 'active', taskId: null });
  expect(scheduledTasks(world)).toEqual([]);
}

/**
 * The worker stopped before the reset of a limit `hours` ahead: one scheduled task, due a minute after the reset, the
 * same time as the continuation record's.
 */
function expectScheduledAfterReset(world: IntegrationWorld, hours: number): void {
  const record = continuationRecord(world);
  const [task] = scheduledTasks(world);
  expect(scheduledTasks(world)).toHaveLength(1);
  expect(record).toMatchObject({ state: 'active', taskId: task.id });
  expect(Number(record.continueAt)).toBe(Number(record.resetsAt) + MINUTE_SECONDS);
  expect(Date.parse(String(task.dueAt)) / 1000).toBe(Number(record.continueAt));
  expect(Math.abs(Number(record.resetsAt) - nowSeconds() - hours * HOUR_SECONDS)).toBeLessThan(
    MINUTE_SECONDS
  );
}

/** The scheduled task that continues the interrupted task, as dev-bot sends it and the fast lane hands it over. */
function scheduledContinuation(world: IntegrationWorld, date: number): Record<string, unknown> {
  return message(SCHEDULED_CONTINUATION_TEXT, {
    message_id: `scheduled-${String(continuationRecord(world).taskId)}`,
    handover: true,
    date,
  });
}

/** Wait until the continuation record's limit has reset (the clock, not a fixed time). */
async function resetPassed(world: IntegrationWorld): Promise<void> {
  const resetMs = Number(continuationRecord(world).resetsAt) * 1000;
  await world.waitFor('the reset', () => Date.now() >= resetMs);
}

/**
 * dev-bot after the worker stopped, once the scheduled task is due: the task handed over to the worker's queue, and
 * the next worker started for it (UP_AT: the hand-over's time, as dev-bot's start after a stop sets it).
 */
async function startForScheduledTask(world: IntegrationWorld): Promise<ChildProcess> {
  await resetPassed(world);
  const date = nowSeconds();
  world.enqueueWorker(scheduledContinuation(world, date));
  return world.startWorker({ UP_AT: String(date) });
}

/** The next worker (started by `start`) drives `drive`, then stops (SIGTERM, also when the drive fails). */
async function nextRun(
  world: IntegrationWorld,
  start: () => Promise<ChildProcess>,
  drive: (worker: ChildProcess) => Promise<void>
): Promise<void> {
  const worker = await start();
  try {
    await drive(worker);
    await world.settle();
  } finally {
    await world.stop(worker);
  }
}

/** The periodic save's interval in the scenario: a save, then quiet time to settle before the next one. */
const PERIODIC_SAVE_MS = '2500';
/** A background subagent the session runs (task events as Claude Code streams them). */
const BACKGROUND_AGENT_STEPS = [
  {
    message: {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_agent',
            name: 'Agent',
            input: { description: 'Review the PR', run_in_background: true },
          },
        ],
      },
    },
  },
  {
    system: {
      subtype: 'task_started',
      task_id: 'agent-1',
      run_id: 'run-1',
      tool_use_id: 'toolu_agent',
      description: 'Review the PR',
      subagent_type: 'general-purpose',
      task_type: 'local_agent',
      is_backgrounded: true,
    },
  },
  {
    message: {
      type: 'user',
      parent_tool_use_id: null,
      tool_use_result: { status: 'async_launched', agentId: 'agent-1' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'launched' }],
      },
    },
  },
  {
    system: {
      subtype: 'background_tasks_changed',
      tasks: [
        {
          task_id: 'agent-1',
          run_id: 'run-1',
          task_type: 'local_agent',
          subagent_type: 'general-purpose',
          description: 'Review the PR',
        },
      ],
    },
  },
];

/** A made-up token a command prints (put together: no scanner takes this file for a leak). */
const PRINTED_TOKEN = `ghp_${'a1B2'.repeat(9)}`;
/** What the rich messages (step details opened or redrawn, a subagent's steps) showed. */
const richTexts = (world: IntegrationWorld): string[] =>
  world
    .telegram()
    .filter(({ body }) => body.rich_message)
    .map(({ body }) => JSON.stringify(body.rich_message));
/** The files the shown subagent's stream waits for, in order. */
const AGENT_RELEASE = {
  RESULT: 'release-agent-result',
  CALLS: 'release-agent-calls',
  RESULTS: 'release-agent-results',
  END: 'release-agent-end',
} as const;
/** A message of the background subagent, as Claude Code forwards it. */
const fromAgent = (type: 'assistant' | 'user', item: Record<string, unknown>) => ({
  message: {
    type,
    agent_id: 'agent-1',
    parent_tool_use_id: 'toolu_agent',
    message: { role: type, content: [item] },
  },
});
const toolResult = (id: string, content: string) => ({
  type: 'tool_result',
  tool_use_id: id,
  content,
});
/** Calls the subagent makes side by side. */
const LIVE_CALLS = Array.from({ length: 6 }, (_, i) => ({
  type: 'tool_use',
  id: `toolu_live_${i + 1}`,
  name: 'Bash',
  input: { command: `check ${i + 1}` },
}));

/** Wait until the running turn has started (its prompt reached Claude) and the worker is quiet. */
async function turnStarted(world: IntegrationWorld, worker: ChildProcess, prompt: RegExp) {
  await world.waitFor(
    `the turn of ${prompt}`,
    (events) => events.some((e) => e.kind === 'claude-prompt' && prompt.test(String(e.text))),
    { process: worker }
  );
  await world.settle();
}

/** One scenario in its own world (the scenarios run concurrently: nothing is shared between them). */
async function run(name: string, scenario: WorkerScenario): Promise<void> {
  const world = new IntegrationWorld();
  try {
    await runIn(world, name, scenario);
  } finally {
    world.cleanup();
  }
}

async function runIn(
  world: IntegrationWorld,
  name: string,
  scenario: WorkerScenario
): Promise<void> {
  world.seedS3('state/meta.json', { sessionId: null });
  for (const [key, value] of Object.entries(scenario.seed ?? {})) world.seedS3(key, value);
  world.writeJson('claude.json', scenario.claude ?? {});
  if (scenario.google) world.writeJson('google.json', scenario.google);
  for (const [file, value] of Object.entries(scenario.canned ?? {})) world.writeJson(file, value);
  for (const [id, content] of Object.entries(scenario.files ?? {}))
    world.seedTelegramFile(id, content);
  const worker = world.startWorker(scenario.env);
  try {
    await world.waitForTelegram('sendMessage', READY, { process: worker, timeoutMs: WAIT_MS });
    await scenario.drive(world, worker);
    await world.settle();
    await world.stop(worker);
  } catch (error) {
    await world.stop(worker);
    throw new Error(`${String(error)}\n--- worker log ---\n${world.workerLog().slice(-6000)}`, {
      cause: error,
    });
  }
  const record = world.record(scenario.record);
  expect(record).toEqual(fixture('worker', name, record));
}

describe.concurrent('integration: worker', () => {
  it(
    'answers a message and saves the session on SIGTERM',
    () => run('message', SCENARIO_MESSAGE),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'versions: the worker writes the version of its image; the platform and the next start are the fast lane’s',
    () =>
      run('versions', {
        ...SCENARIO_MESSAGE,
        // What the fast lane wrote after an apply that moved it to a newer image than this worker runs
        seed: {
          'state/status.json': {
            shared: { platform: APPLIED_PLATFORM, nextWorkerVersion: PUBLISHED_IMAGE },
          },
        },
        env: { DEV_WORKER_VERSION: RUNNING_WORKER },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a voice message: transcribed, answered in text and voice',
    () => run('voice', SCENARIO_VOICE),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'two voice messages, the second during the first’s turn: two answers, each with its voice reply',
    () =>
      run(
        'voice-two-answers',
        voiceThenMessage([spokenAnswer(VOICE_ANSWER_ONE)], voiceMessage('voice-2'), 2)
      ),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'two voice messages answered in one answer: one voice reply',
    () =>
      run(
        'voice-one-answer',
        voiceThenMessage(
          [{ readNext: true }, spokenAnswer(VOICE_ANSWER_TWO)],
          voiceMessage('voice-2'),
          1
        )
      ),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a text message during a voice message’s turn: only the voice message’s answer is spoken',
    () =>
      run(
        'voice-then-text',
        voiceThenMessage([spokenAnswer(VOICE_ANSWER_ONE)], message('And the checks?'), 1)
      ),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a question with buttons: the pressed option goes back to Claude',
    () => run('question', SCENARIO_QUESTION),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a permission prompt in manual mode: allowed with the button',
    () =>
      run('permission', {
        seed: { 'state/meta.json': { sessionId: null, mode: 'manual' } },
        claude: {
          turns: [
            {
              match: 'запусти тести',
              steps: [
                {
                  ask: 'Bash',
                  input: { command: 'npm test', description: 'Run the tests' },
                  result: 'ok',
                },
                { text: 'Тести пройшли.' },
              ],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти тести'));
          await world.waitAndPress(/Дозволити|Allow|✅/, 'worker', { process: worker });
          await world.waitForTelegram('sendMessage', /Тести пройшли/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a plan in plan mode: sent with buttons, approved to run in bypass',
    () =>
      run('plan', {
        seed: { 'state/meta.json': { sessionId: null, mode: 'plan' } },
        claude: {
          turns: [
            {
              match: 'сплануй',
              steps: [
                {
                  ask: 'ExitPlanMode',
                  input: {
                    plan: '# Golden plan\n\n## Steps\n\n1. Write the test\n2. Fix the code\n',
                  },
                },
                { text: 'Виконую план.' },
              ],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('сплануй зміну'));
          await world.waitAndPress(/bypass/i, 'worker', { process: worker });
          await world.waitForTelegram('sendMessage', /Виконую план/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/model: the buttons, a choice applied to the live session',
    () =>
      run('model-command', {
        // The pinned status follows the model the session says it runs on
        claude: { namesModel: true },
        drive: async (world, worker) => {
          world.enqueueWorker(message('/model'));
          await world.waitAndPress(/sonnet/i, 'worker', { process: worker });
          await world.waitFor(
            'setModel',
            (events) => events.some((e) => e.kind === 'claude-control' && e.call === 'setModel'),
            { process: worker }
          );
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/autocompact: the buttons, a window chosen',
    () =>
      run('autocompact-command', {
        drive: async (world, worker) => {
          world.enqueueWorker(message('/autocompact'));
          await world.waitAndPress(/400K/, 'worker', { process: worker });
          await world.settle();
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/agents with no subagents, /context, /status, /plans, /scheduled, /background',
    () => run('report-commands', SCENARIO_REPORT_COMMANDS),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a background task: listed while it runs, its end reported',
    () =>
      run('background-task', {
        claude: {
          turns: [
            {
              match: 'фоном',
              steps: [
                {
                  tool: 'Bash',
                  input: {
                    command: 'sleep 600',
                    run_in_background: true,
                    description: 'Long build',
                  },
                  result: 'Command running in background with ID: bg-1',
                },
                {
                  system: {
                    subtype: 'background_tasks_changed',
                    tasks: [
                      { task_id: 'bg-1', task_type: 'local_bash', description: 'Long build' },
                    ],
                  },
                },
                { text: 'Збірка йде у фоні.' },
              ],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти збірку фоном'));
          await world.waitForTelegram('sendMessage', /Збірка йде у фоні/, { process: worker });
          world.enqueueWorker(message('/background'));
          await world.settle();
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/agents lists a subagent resumed with SendMessage after it finished',
    () =>
      run('agents-resumed', {
        claude: {
          turns: [
            {
              match: 'запусти агента',
              steps: [
                {
                  message: {
                    type: 'assistant',
                    parent_tool_use_id: null,
                    message: {
                      role: 'assistant',
                      content: [
                        {
                          type: 'tool_use',
                          id: 'toolu_agent',
                          name: 'Agent',
                          input: { description: 'Review the PR', run_in_background: true },
                        },
                      ],
                    },
                  },
                },
                {
                  system: {
                    subtype: 'task_started',
                    task_id: 'agent-1',
                    run_id: 'run-1',
                    tool_use_id: 'toolu_agent',
                    description: 'Review the PR',
                    subagent_type: 'general-purpose',
                    task_type: 'local_agent',
                    is_backgrounded: true,
                  },
                },
                {
                  message: {
                    type: 'user',
                    parent_tool_use_id: null,
                    tool_use_result: { status: 'async_launched', agentId: 'agent-1' },
                    message: {
                      role: 'user',
                      content: [
                        { type: 'tool_result', tool_use_id: 'toolu_agent', content: 'launched' },
                      ],
                    },
                  },
                },
                {
                  system: {
                    subtype: 'task_notification',
                    task_id: 'agent-1',
                    run_id: 'run-1',
                    status: 'completed',
                    summary: 'Reviewed',
                  },
                },
                { text: 'Агент закінчив.' },
              ],
            },
            {
              match: 'продовж агента',
              steps: [
                {
                  message: {
                    type: 'assistant',
                    parent_tool_use_id: null,
                    message: {
                      role: 'assistant',
                      content: [
                        {
                          type: 'tool_use',
                          id: 'toolu_send',
                          name: 'SendMessage',
                          input: { to: 'agent-1', message: 'Check the tests too' },
                        },
                      ],
                    },
                  },
                },
                // The resumed run: the same task id, a new run id, SendMessage's tool_use_id; SendMessage's result
                // comes at once, then the late notification of the first run
                {
                  system: {
                    subtype: 'task_started',
                    task_id: 'agent-1',
                    run_id: 'run-2',
                    tool_use_id: 'toolu_send',
                    description: 'Review the PR',
                    subagent_type: 'general-purpose',
                    task_type: 'local_agent',
                    is_backgrounded: true,
                  },
                },
                {
                  message: {
                    type: 'user',
                    parent_tool_use_id: null,
                    tool_use_result: { success: true, resumedAgentId: 'agent-1' },
                    message: {
                      role: 'user',
                      content: [
                        { type: 'tool_result', tool_use_id: 'toolu_send', content: 'Resuming' },
                      ],
                    },
                  },
                },
                {
                  system: {
                    subtype: 'task_notification',
                    task_id: 'agent-1',
                    run_id: 'run-1',
                    status: 'completed',
                    summary: 'Reviewed',
                  },
                },
                {
                  system: {
                    subtype: 'background_tasks_changed',
                    tasks: [
                      {
                        task_id: 'agent-1',
                        run_id: 'run-2',
                        task_type: 'local_agent',
                        subagent_type: 'general-purpose',
                        description: 'Review the PR',
                      },
                    ],
                  },
                },
                { text: 'Агент знову працює.' },
              ],
            },
            {
              // It ends (it leaves the live set); a resume that brings no task_started at all is still listed:
              // the live set is what tells
              match: 'ще раз',
              steps: [
                {
                  system: {
                    subtype: 'task_notification',
                    task_id: 'agent-1',
                    run_id: 'run-2',
                    status: 'completed',
                    summary: 'Tests checked',
                  },
                },
                { system: { subtype: 'background_tasks_changed', tasks: [] } },
                {
                  system: {
                    subtype: 'background_tasks_changed',
                    tasks: [
                      {
                        task_id: 'agent-1',
                        run_id: 'run-3',
                        task_type: 'local_agent',
                        subagent_type: 'general-purpose',
                        description: 'Review the PR',
                      },
                    ],
                  },
                },
                { text: 'Агент утретє працює.' },
              ],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти агента'));
          await world.waitForTelegram('sendMessage', /Агент закінчив/, { process: worker });
          world.enqueueWorker(message('продовж агента'));
          await world.waitForTelegram('sendMessage', /Агент знову працює/, { process: worker });
          world.enqueueWorker(message('/agents'));
          await world.waitForTelegram('sendMessage', /Agents: in the chat now/, {
            process: worker,
          });
          world.enqueueWorker(message('ще раз'));
          await world.waitForTelegram('sendMessage', /Агент утретє працює/, { process: worker });
          world.enqueueWorker(message('/agents'));
          await world.settle();
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'stops itself when idle and saves',
    () =>
      run('idle-stop', {
        env: { IDLE_TIMEOUT_SECONDS: IDLE_SECONDS },
        drive: async (world, worker) => {
          world.enqueueWorker(message('привіт'));
          await world.waitForTelegram('sendMessage', /golden ok/, { process: worker });
          await world.exited(worker, IDLE_STOP_WAIT_MS);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'restores the saved session, plans and memory, and resumes it',
    () =>
      run('restore', {
        seed: {
          'state/meta.json': {
            sessionId: 'golden-old-session',
            model: 'sonnet',
            mode: 'auto',
            timeZone: 'Europe/Kyiv',
          },
          [`${TRANSCRIPTS_DIR}/golden-old-session.jsonl`]: '{"type":"user"}\n',
          'plans/2026-12-01T10-00-golden-plan.md': '# Golden plan\n\nSteps.\n',
          'memory/-home-worker-example-project/MEMORY.md': '- [Golden](golden.md) — a memory\n',
          'memory/-home-worker-example-project/golden.md': '---\nname: golden\n---\nA memory.\n',
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('продовжуй'));
          await world.waitForTelegram('sendMessage', /golden ok/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a task handed over by the fast lane (e.g. a scheduled task)',
    () =>
      run('handover', {
        claude: { turns: [{ match: 'Перевір CI', steps: [{ text: 'CI зелений.' }] }] },
        drive: async (world, worker) => {
          world.enqueueWorker(
            message(
              '[Handed over by the fast lane: a scheduled task]\n\nTask: Перевір CI на main і скажи результат.',
              { handover: true }
            )
          );
          await world.waitForTelegram('sendMessage', /CI зелений/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a control message from the fast lane: the model changed in the live session',
    () =>
      run('control', {
        drive: async (world, worker) => {
          world.enqueueWorker(
            message('/model sonnet', { control: { model: 'sonnet' }, handover: true })
          );
          await world.waitForTelegram('sendMessage', /changed in the fast lane/, {
            process: worker,
          });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/stop interrupts the running turn',
    () =>
      run('stop', {
        claude: {
          turns: [
            {
              match: 'довга задача',
              steps: [{ text: 'Починаю…' }, { waitFor: 'interrupt' }, { text: 'не має дійти' }],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('довга задача'));
          await world.waitFor(
            'the turn started',
            (events) => events.some((e) => e.kind === 'claude-prompt'),
            { process: worker }
          );
          await world.settle();
          world.enqueueWorker(message('/stop', { interrupt: true }));
          await world.waitFor(
            'interrupt',
            (events) => events.some((e) => e.kind === 'claude-control' && e.call === 'interrupt'),
            { process: worker }
          );
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a control message from the fast lane: the chat language switched live, Claude told at once in a quiet turn',
    () =>
      run('language-control', {
        claude: { turns: [{ match: 'привіт', steps: [{ text: 'Привіт! Я тут.' }] }] },
        drive: async (world, worker) => {
          world.enqueueWorker(
            message('/language uk', { control: { language: 'uk' }, handover: true })
          );
          await world.waitForTelegram('sendMessage', /змінено в Лямбді/, { process: worker });
          // The owner's message waits for the end of the note's quiet turn
          await languageNoteTaken(world, worker);
          world.enqueueWorker(message('привіт'));
          await world.waitForTelegram('sendMessage', /Привіт! Я тут/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "/language in the worker: the chat switched, the owner chat's menu set in that language (and recorded for the fast lane's check)",
    () =>
      run('language', {
        record: { replace: [MENU_HASH] },
        drive: async (world, worker) => {
          world.enqueueWorker(message('/language uk'));
          // The menu is set before the line that the language changed
          await world.waitForTelegram('sendMessage', /Мова чату: Українська/, { process: worker });
          await languageNoteTaken(world, worker);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a voice message Gemini cannot transcribe (overloaded after its retry): AWS Transcribe takes it',
    () =>
      run('voice-transcribe-fallback', {
        google: { transcriptStatus: 503 },
        canned: { 'transcribe.json': { transcript: 'Що з CI на main?' } },
        files: { 'voice-3': 'OggS-golden-voice' },
        claude: {
          turns: [
            {
              match: 'Що з CI на main',
              steps: [{ text: 'CI зелений.\n\n<voice>CI зелений.</voice>' }],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(
            message('', {
              attachments: [
                { kind: 'voice', file_id: 'voice-3', mime_type: 'audio/ogg', duration: 3 },
              ],
            })
          );
          await world.waitFor(
            'a voice reply',
            (events) => events.some((e) => e.kind === 'telegram' && e.method === 'sendVoice'),
            { process: worker }
          );
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "an on-call report sent since the session last looked: downloaded, Claude gets the note with the owner's message",
    () =>
      run('oncall-note', {
        seed: {
          [`oncall/${ONCALL_RUN}/claude-transcript.jsonl`]: '{"type":"assistant"}\n',
        },
        canned: { 'gh.json': ONCALL_GH },
        claude: { turns: [{ match: 'on-call', steps: [{ text: 'Беру розслідування.' }] }] },
        record: { replace: [LOCALE_DATE] },
        drive: async (world, worker) => {
          world.enqueueWorker(message('що там в on-call?'));
          await world.waitForTelegram('sendMessage', /Беру розслідування/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/timezone <city>: the geocoder finds several, the owner picks one, the zone is saved',
    () =>
      run('timezone', {
        canned: { 'geocoding.json': { en: SPRINGFIELDS } },
        drive: async (world, worker) => {
          // The start's speech budget pull first: the geocoder's calls then follow it in the record
          await world.waitFor(
            'the speech budget pull',
            (events) =>
              events.some((e) => e.kind === 'google' && e.host === 'pubsub.googleapis.com'),
            { process: worker }
          );
          world.enqueueWorker(message('/timezone Springfield'));
          await world.waitAndPress(/Massachusetts/, 'worker', { process: worker });
          await world.waitForTelegram('sendMessage', /America\/New_York/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a long turn is saved periodically: the session is in the bucket although the worker is killed (no SIGTERM)',
    () =>
      run('periodic-save', {
        env: { PERIODIC_SAVE_MS },
        claude: {
          turns: [
            {
              match: 'довга задача',
              steps: [{ text: 'Починаю…' }, { waitFor: 'interrupt' }, { text: 'не має дійти' }],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('довга задача'));
          await turnStarted(world, worker, /довга задача/);
          // The periodic save: the working copy first, the session's meta.json last
          await world.waitFor(
            'the periodic save',
            (events) => {
              const archive = events.findIndex(
                (e) => e.kind === 's3' && e.key === 'state/workspace.tar.gz'
              );
              return (
                archive >= 0 &&
                events
                  .slice(archive)
                  .some((e) => e.kind === 's3' && e.op === 'put' && e.key === 'state/meta.json')
              );
            },
            { process: worker }
          );
          await world.settle();
          // Killed in the middle of the turn: no stop of its own, no save on the way out
          await world.stop(worker, 'SIGKILL');
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "the plan limit: the owner's turn refused, its continuation scheduled; the next message is queued for it",
    TIME_OF_DAY_SCENARIO,
    () =>
      run('plan-limit', {
        claude: {
          turns: [
            {
              match: 'зроби звіт',
              steps: [
                {
                  message: {
                    type: 'rate_limit_event',
                    rate_limit_info: {
                      status: 'rejected',
                      rateLimitType: 'five_hour',
                      resetsAt: nowSeconds() + 2 * HOUR_SECONDS,
                      utilization: 1,
                    },
                  },
                },
                { result: "You've hit your limit · resets 7pm (UTC)", isError: true },
              ],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /Claude limit reached/, { process: worker });
          world.enqueueWorker(message('а тепер?'));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
        },
      })
  );

  it(
    "the weekly limit with a background task running, known only from Claude Code's text: one limit line (the continuation scheduled), then the idle stop",
    () =>
      run('plan-limit-background', {
        env: { IDLE_TIMEOUT_SECONDS: IDLE_SECONDS },
        claude: {
          turns: [
            {
              match: 'фоном',
              steps: [
                {
                  tool: 'Bash',
                  input: {
                    command: 'sleep 600',
                    run_in_background: true,
                    description: 'Long build',
                  },
                  result: 'Command running in background with ID: bg-1',
                },
                {
                  system: {
                    subtype: 'background_tasks_changed',
                    tasks: [
                      { task_id: 'bg-1', task_type: 'local_bash', description: 'Long build' },
                    ],
                  },
                },
                { text: 'Збірка йде у фоні.' },
              ],
            },
            {
              match: 'зроби звіт',
              steps: [{ result: claudeLimitText('weekly', WEEKLY_RESET_HOURS), isError: true }],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти збірку фоном'));
          await world.waitForTelegram('sendMessage', /Збірка йде у фоні/, { process: worker });
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /Claude limit reached/, { process: worker });
          // The background task does not keep the worker up while the limit lasts
          await world.exited(worker, IDLE_STOP_WAIT_MS);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'an API 429 (rate_limit_error): plain words and the retry button; the press sends the message again',
    () =>
      run('api-rate-limit', {
        claude: {
          turns: [
            {
              match: 'онови залежності',
              steps: [
                {
                  result:
                    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed the rate limit for your organization"}}',
                  isError: true,
                },
              ],
            },
            { match: 'онови залежності', steps: [{ text: 'Залежності оновлено.' }] },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('онови залежності'));
          await world.waitAndPress(/Retry/, 'worker', { process: worker });
          await world.waitForTelegram('sendMessage', /Залежності оновлено/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'Telegram unavailable when the answer goes out (502 on every attempt): kept; once Telegram answers again, one line naming Telegram and the answer',
    () =>
      run('telegram-outage', {
        claude: { turns: [{ match: 'how is CI', steps: [{ text: ANSWER_CI }] }] },
        canned: {
          'telegram.json': {
            failures: [
              {
                method: 'sendMessage',
                text: ANSWER_CI,
                status: TELEGRAM_UNAVAILABLE,
                times: HTTP_ATTEMPTS,
              },
            ],
          },
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('how is CI'));
          await world.waitFor(
            'the answer failed on every attempt',
            (events) => answersSent(events) === HTTP_ATTEMPTS,
            { process: worker }
          );
          // Telegram is back: the owner's next command is answered, the outage line and the kept answer follow
          world.enqueueWorker(message('/background'));
          await world.waitForTelegram('sendMessage', /Telegram was unavailable/, {
            process: worker,
          });
          await world.waitFor(
            'the kept answer',
            (events) => answersSent(events) === HTTP_ATTEMPTS + 1,
            { process: worker }
          );
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "Telegram's flood control on the answer (429, retry_after): it waits and sends it once",
    () =>
      run('telegram-flood-control', {
        claude: { turns: [{ match: 'how is CI', steps: [{ text: ANSWER_CI }] }] },
        canned: {
          'telegram.json': {
            failures: [
              {
                method: 'sendMessage',
                text: ANSWER_CI,
                status: TELEGRAM_FLOOD_CONTROL,
                retryAfter: RETRY_AFTER_SECONDS,
              },
            ],
          },
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('how is CI'));
          await world.waitFor('the answer after the wait', (events) => answersSent(events) === 2, {
            process: worker,
          });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'Telegram fails a step edit (502) and the turn ends while its retry waits: the retry is given up, the final status is the last edit',
    () =>
      run('telegram-step-retry', {
        claude: {
          turns: [{ match: 'how is CI', steps: [...REPORT_STEPS, { text: ANSWER_CI }] }],
        },
        canned: {
          'telegram.json': {
            failures: [
              { method: 'editMessageText', text: 'Working… step', status: TELEGRAM_UNAVAILABLE },
            ],
          },
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('how is CI'));
          await world.waitFor('the answer', (events) => answersSent(events) === 1, {
            process: worker,
          });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "/agents on a subagent with a long history: its brief and its last messages in one message; under Telegram's flood control the next /agents and the switch back are still answered",
    () =>
      run('agents-view-history', {
        // A press switches the view: its line in the chat and the redraw of the list are sent side by side
        record: { sideBySide: [[/Now in the chat: 🤖/, /"editMessageText".*<b>🤖 Review the PR/]] },
        claude: {
          turns: [
            {
              match: 'агента фоном',
              steps: [...BACKGROUND_AGENT_STEPS, { text: 'Агент працює у фоні.' }],
            },
          ],
        },
        canned: {
          'subagents.json': {
            'agent-1': [
              { type: 'user', message: { content: 'Review the PR and report problems.' } },
              ...Array.from({ length: SUBAGENT_HISTORY_ENTRIES }, (_, i) => ({
                type: 'assistant',
                message: { content: [{ type: 'text', text: `Checked file ${i}.` }] },
              })),
            ],
          },
          // Telegram's flood control on the replay (the 429s of 2026-12-07: one message per history entry)
          'telegram.json': {
            failures: [
              {
                method: 'sendMessage',
                text: `Checked file ${SUBAGENT_HISTORY_ENTRIES - 1}`,
                status: TELEGRAM_FLOOD_CONTROL,
                retryAfter: RETRY_AFTER_SECONDS,
              },
            ],
          },
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти агента фоном'));
          await world.waitForTelegram('sendMessage', /Агент працює у фоні/, { process: worker });
          world.enqueueWorker(message('/agents'));
          await world.waitAndPress(/Review the PR/, 'worker', { process: worker });
          await world.waitFor(
            'the replay refused by flood control',
            (events) =>
              events.some((e) => e.kind === 'telegram' && e.failed === TELEGRAM_FLOOD_CONTROL),
            { process: worker }
          );
          world.enqueueWorker(message('/agents'));
          world.pressButton(/Main agent/);
          await world.waitForTelegram('sendMessage', /^🧠 Main agent$/, { process: worker });
          await world.settle();
          // One replay message (sent again after the wait), not one per history entry
          expect(sentCount(world, /Checked file/)).toBe(2);
          expect(sentCount(world, /Agents: in the chat now/)).toBe(2);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/agents: a subagent’s steps with everything in them, from its history and live: results where the steps are, also in an earlier message; a new message when one is full',
    () =>
      run('agents-live-steps', {
        record: {
          // The switch's line and the redraw of the list are sent side by side
          sideBySide: [[/Now in the chat: 🤖/, /"editMessageText".*<b>🤖 Review the PR/]],
        },
        claude: {
          turns: [
            {
              match: 'агента фоном',
              steps: [
                ...BACKGROUND_AGENT_STEPS,
                { text: 'Агент працює у фоні.' },
                { endTurn: true },
                { waitFor: AGENT_RELEASE.RESULT },
                fromAgent('user', toolResult('toolu_h2', 'src/a.ts')),
                { waitFor: AGENT_RELEASE.CALLS },
                fromAgent('assistant', { type: 'text', text: 'Checking the tests.' }),
                ...LIVE_CALLS.map((call) => fromAgent('assistant', call)),
                { waitFor: AGENT_RELEASE.RESULTS },
                ...LIVE_CALLS.slice(0, -1).map(({ id }) =>
                  fromAgent('user', toolResult(id, `${PRINTED_TOKEN}\n${'o'.repeat(8_000)}`))
                ),
                { waitFor: AGENT_RELEASE.END },
                {
                  system: {
                    subtype: 'task_notification',
                    task_id: 'agent-1',
                    run_id: 'run-1',
                    status: 'completed',
                    summary: 'Reviewed',
                  },
                },
              ],
            },
          ],
        },
        canned: {
          'subagents.json': {
            'agent-1': [
              { type: 'user', message: { content: 'Review the PR and report problems.' } },
              {
                type: 'assistant',
                timestamp: '2026-12-07T08:39:00.000Z',
                message: {
                  id: 'msg_1',
                  content: [
                    {
                      type: 'tool_use',
                      id: 'toolu_h1',
                      name: 'Bash',
                      input: { command: 'git diff', description: 'Read the diff', timeout: 60_000 },
                    },
                  ],
                },
              },
              {
                type: 'user',
                timestamp: '2026-12-07T08:39:02.000Z',
                message: { content: [toolResult('toolu_h1', `- a\n+ b ${PRINTED_TOKEN}`)] },
              },
              {
                type: 'assistant',
                message: {
                  id: 'msg_2',
                  content: [
                    { type: 'tool_use', id: 'toolu_h2', name: 'Grep', input: { pattern: 'b' } },
                  ],
                },
              },
            ],
          },
        },
        drive: async (world, worker) => {
          const options = { process: worker };
          const shown = (method: string, pattern: RegExp) =>
            world.waitFor(
              `${method} with ${pattern}`,
              () =>
                world
                  .telegram()
                  .some(
                    ({ method: name, body }) =>
                      name === method && pattern.test(JSON.stringify(body.rich_message ?? ''))
                  ),
              options
            );
          world.enqueueWorker(message('запусти агента фоном'));
          await world.waitForTelegram('sendMessage', /Агент працює у фоні/, options);
          world.enqueueWorker(message('/agents'));
          await world.waitAndPress(/Review the PR/, 'worker', options);
          await shown('sendRichMessage', /1\. Bash: git diff[^"]*✅.*2\. Grep: b · ⏳/);
          world.writeJson(AGENT_RELEASE.RESULT, {});
          await shown('editMessageText', /2\. Grep: b · ✅.*src\/a\.ts/);
          world.writeJson(AGENT_RELEASE.CALLS, {});
          // Two running steps are a full message (room for their results), the others go to the next ones
          await shown('sendRichMessage', /3\. Bash.*4\. Bash/);
          await shown('sendRichMessage', /5\. Bash.*6\. Bash/);
          await shown('sendRichMessage', /7\. Bash.*8\. Bash/);
          world.writeJson(AGENT_RELEASE.RESULTS, {});
          await shown('editMessageText', /3\. Bash[^"]*✅.*4\. Bash[^"]*✅/);
          await shown('editMessageText', /5\. Bash[^"]*✅.*6\. Bash[^"]*✅/);
          await shown('editMessageText', /7\. Bash[^"]*✅.*8\. Bash[^"]*⏳/);
          world.writeJson(AGENT_RELEASE.END, {});
          await world.waitForTelegram('sendMessage', /^🧠 Main agent$/, options);
          await world.settle();
          const texts = richTexts(world);
          expect(texts.at(-1)).toMatch(/7\. Bash[^"]*✅.*8\. Bash[^"]*⏹/);
          expect(texts.join('\n')).not.toContain(PRINTED_TOKEN);
          for (const { body } of world.telegram().filter(({ body: sent }) => sent.rich_message))
            expect(JSON.stringify(body.reply_markup ?? {})).not.toContain('callback_data');
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/agents: Telegram refuses the rich message: the view goes on with one line per step',
    () =>
      run('agents-steps-refused', {
        // A press switches the view: its line in the chat and the redraw of the list are sent side by side
        record: {
          sideBySide: [
            [/Now in the chat: 🤖/, /"editMessageText".*<b>🤖 Review the PR/],
            [/"editMessageText".*<b>🧠 main/, /"text":"🧠 Main agent"/],
          ],
        },
        claude: {
          turns: [
            {
              match: 'агента фоном',
              steps: [
                ...BACKGROUND_AGENT_STEPS,
                { text: 'Агент працює у фоні.' },
                { endTurn: true },
                { waitFor: AGENT_RELEASE.CALLS },
                fromAgent('assistant', LIVE_CALLS[0]),
                { waitFor: AGENT_RELEASE.RESULTS },
                fromAgent('user', toolResult(LIVE_CALLS[0].id, 'ok')),
                fromAgent('assistant', LIVE_CALLS[1]),
              ],
            },
          ],
        },
        canned: {
          'telegram.json': {
            failures: [
              {
                method: 'sendRichMessage',
                rich: true,
                status: 400,
                description: 'Bad Request: rich messages are not available',
                times: 100,
              },
            ],
          },
        },
        drive: async (world, worker) => {
          const options = { process: worker };
          world.enqueueWorker(message('запусти агента фоном'));
          await world.waitForTelegram('sendMessage', /Агент працює у фоні/, options);
          world.enqueueWorker(message('/agents'));
          await world.waitAndPress(/Review the PR/, 'worker', options);
          await world.waitForTelegram('sendMessage', /Now in the chat: 🤖/, options);
          world.writeJson(AGENT_RELEASE.CALLS, {});
          await world.waitForTelegram('sendMessage', /🔧 Review the PR\nBash: check 1$/, options);
          world.writeJson(AGENT_RELEASE.RESULTS, {});
          await world.waitForTelegram('editMessageText', /Bash: check 1\nBash: check 2$/, options);
          world.pressButton(/Main agent/);
          await world.waitForTelegram('sendMessage', /^🧠 Main agent$/, options);
          await world.settle();
          expect(richTexts(world)).toHaveLength(1);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/stop interrupts only the turn: a background subagent keeps running',
    () =>
      run('stop-keeps-background', {
        claude: {
          turns: [
            {
              match: 'агента фоном',
              steps: [...BACKGROUND_AGENT_STEPS, { text: 'Агент працює у фоні.' }],
            },
            {
              match: 'довга задача',
              steps: [{ text: 'Починаю…' }, { waitFor: 'interrupt' }, { text: 'не має дійти' }],
            },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти агента фоном'));
          await world.waitForTelegram('sendMessage', /Агент працює у фоні/, { process: worker });
          world.enqueueWorker(message('довга задача'));
          await turnStarted(world, worker, /довга задача/);
          world.enqueueWorker(message('/stop', { interrupt: true }));
          await world.waitFor(
            'interrupt',
            (events) => events.some((e) => e.kind === 'claude-control' && e.call === 'interrupt'),
            { process: worker }
          );
          await world.settle();
          world.enqueueWorker(message('/background'));
          await world.settle();
        },
      }),
    SCENARIO_TIMEOUT_MS
  );
});

/** The task a plan limit interrupted, continued after the reset (docs/DEV_WORKER.md, "Claude plan limits"). */
describe.concurrent('integration: worker under the plan limit', () => {
  it(
    'the reset while the worker is up: the owner’s task refused after its steps, continued in-process at the reset ("▶️")',
    () =>
      run('limit-short', {
        env: LIMIT_KNOBS,
        claude: {
          turns: [
            { match: 'зроби звіт', steps: [...REPORT_STEPS, { planLimit: SHORT_LIMIT }] },
            { match: CONTINUE_NOTE, steps: [{ text: 'Звіт готовий.' }] },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          await world.waitForTelegram('sendMessage', /▶️ Limit reset/, { process: worker });
          await world.waitForTelegram('sendMessage', /Звіт готовий/, { process: worker });
          // No scheduled task: the running worker continued it itself
          expect(scheduledTasks(world)).toEqual([]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the reset while the worker is up, a message meanwhile: only "📥 Queued"; at the reset the note first, then the message, in one turn',
    () =>
      run('limit-short-queued', {
        env: LIMIT_KNOBS,
        claude: {
          turns: [
            { match: 'зроби звіт', steps: [...REPORT_STEPS, { planLimit: SHORT_LIMIT }] },
            {
              match: `${CONTINUE_NOTE}.*Queued message 1 of 1.*додай графік`,
              steps: [{ text: 'Звіт готовий, графік додав.' }],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          world.enqueueWorker(message('і додай графік', { message_id: 101 }));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
          await world.waitForTelegram('sendMessage', /графік додав/, { process: worker });
          // One turn for both: the continuation note and the queued message in a single prompt
          expect(continuationPrompts(world)).toHaveLength(1);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the idle stop before the reset: the scheduled task left at the stop; the fast lane queues the next message; the task restores the session and continues with it',
    () =>
      run('limit-idle-stop', {
        env: { IDLE_TIMEOUT_SECONDS: IDLE_SECONDS, ...STOP_FIRST_KNOBS },
        claude: {
          turns: [
            { match: 'зроби звіт', steps: [...REPORT_STEPS, { planLimit: SLEPT_THROUGH_LIMIT }] },
            {
              match: `${CONTINUE_NOTE}.*Queued message 1 of 1.*додай графік`,
              steps: [{ text: 'Звіт готовий, графік додав.' }],
            },
          ],
        },
        record: { replace: RESTORED_RUN_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          expectActiveWithoutTask(world);
          await world.exited(worker, IDLE_STOP_WAIT_MS);
          expectScheduledAfterReset(world, 0);
          // The worker sleeps: the fast lane keeps the owner's message for the continuation
          world.enqueueFastLane(message('і додай графік', { message_id: 101 }));
          await world.invokeFastLane().result;
          expect(continuationRecord(world).queue).toHaveLength(1);
          await nextRun(
            world,
            () => startForScheduledTask(world),
            async (next) => {
              await world.waitForTelegram('sendMessage', /графік додав/, { process: next });
            }
          );
          expect(continuationPrompts(world)).toHaveLength(1);
          expect(continuationRecord(world)).toMatchObject({ state: 'done' });
          expect(scheduledTasks(world)).toEqual([]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '/down before the reset: the scheduled task left at the stop, then the session restored and continued with the queued message',
    () =>
      run('limit-down', {
        env: STOP_FIRST_KNOBS,
        claude: {
          turns: [
            { match: 'зроби звіт', steps: [...REPORT_STEPS, { planLimit: DOWN_LIMIT }] },
            {
              match: `${CONTINUE_NOTE}.*Queued message 1 of 1.*додай графік`,
              steps: [{ text: 'Звіт готовий, графік додав.' }],
            },
          ],
        },
        record: { replace: RESTORED_RUN_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          world.enqueueWorker(message('і додай графік', { message_id: 101 }));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
          await world.settle();
          expectActiveWithoutTask(world);
          await world.stop(worker);
          expectScheduledAfterReset(world, 0);
          await nextRun(
            world,
            () => startForScheduledTask(world),
            async (next) => {
              await world.waitForTelegram('sendMessage', /графік додав/, { process: next });
            }
          );
          expect(continuationPrompts(world)).toHaveLength(1);
          expect(scheduledTasks(world)).toEqual([]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the scheduled continuation handed over while the worker still stops: left in the queue, the next start continues it once',
    () =>
      run('limit-stop-delivery', {
        env: STOP_FIRST_KNOBS,
        claude: {
          turns: [
            { match: 'зроби звіт', steps: [...REPORT_STEPS, { planLimit: { resetsIn: 1 } }] },
            { match: CONTINUE_NOTE, steps: [{ text: 'Звіт готовий.' }] },
          ],
        },
        // Telegram's flood control on the stop notice keeps the worker in its stop for a second (it waits retry_after)
        canned: {
          'telegram.json': {
            failures: [
              {
                method: 'sendMessage',
                text: STOP_NOTICE,
                status: TELEGRAM_FLOOD_CONTROL,
                retryAfter: RETRY_AFTER_SECONDS,
              },
            ],
          },
        },
        record: { replace: RESTORED_RUN_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          const stopped = world.stop(worker);
          await world.waitFor(
            'the scheduled task left at the stop',
            (events) =>
              events.some(
                (e) =>
                  e.kind === 's3' && e.op === 'put' && /^state\/scheduled\//.test(String(e.key))
              ),
            { process: worker }
          );
          // dev-bot sends the due task while the worker is still stopping (its stop notice waits): into its queue
          expect(worker.exitCode).toBeNull();
          const date = nowSeconds();
          world.enqueueWorker(scheduledContinuation(world, date));
          await stopped;
          await resetPassed(world);
          // The start dev-bot requested while the worker stopped (UP_AT: the hand-over's time) takes it
          await nextRun(
            world,
            async () => world.startWorker({ UP_AT: String(date) }),
            async (next) => {
              await world.waitForTelegram('sendMessage', /Звіт готовий/, { process: next });
            }
          );
          expect(continuationPrompts(world)).toHaveLength(1);
          expect(sentCount(world, /▶️ Limit reset/)).toBe(1);
          expect(continuationRecord(world)).toMatchObject({ state: 'done' });
          expect(scheduledTasks(world)).toEqual([]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the 5-hour limit: the line with "✖️ Don\'t continue", no task while the worker is up; the idle stop leaves one at the reset + 1 min',
    TIME_OF_DAY_SCENARIO,
    () =>
      run('limit-five-hour', {
        env: { IDLE_TIMEOUT_SECONDS: IDLE_SECONDS },
        claude: {
          turns: [
            {
              match: 'зроби звіт',
              steps: [
                ...REPORT_STEPS,
                { planLimit: { resetsIn: FIVE_HOUR_RESET_HOURS * HOUR_SECONDS } },
              ],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /Claude limit reached \(5-hour\)/, {
            process: worker,
          });
          expectActiveWithoutTask(world);
          await world.exited(worker, IDLE_STOP_WAIT_MS);
          expectScheduledAfterReset(world, FIVE_HOUR_RESET_HOURS);
        },
      })
  );

  it(
    'the weekly limit: the same, the scheduled task on the reset’s day',
    () =>
      run('limit-weekly', {
        env: { IDLE_TIMEOUT_SECONDS: IDLE_SECONDS },
        claude: {
          turns: [
            {
              match: 'зроби звіт',
              steps: [...REPORT_STEPS, { planLimit: WEEKLY_LIMIT }],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /Claude limit reached \(weekly\)/, {
            process: worker,
          });
          expectActiveWithoutTask(world);
          await world.exited(worker, IDLE_STOP_WAIT_MS);
          expectScheduledAfterReset(world, WEEKLY_RESET_HOURS);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '"✖️ Don\'t continue" (the fast lane takes the press): the queue gone, both lanes give the limit line, and the stop leaves no task',
    TIME_OF_DAY_SCENARIO,
    () =>
      run('limit-cancel', {
        claude: {
          turns: [
            {
              match: 'зроби звіт',
              steps: [
                ...REPORT_STEPS,
                { planLimit: { resetsIn: FIVE_HOUR_RESET_HOURS * HOUR_SECONDS } },
              ],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          world.enqueueWorker(message('і додай графік', { message_id: 101 }));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
          world.pressButton(/Don't continue/, 'fast-lane');
          world.enqueueFastLane(message('а тепер?', { message_id: 102 }));
          await world.invokeFastLane().result;
          world.enqueueWorker(message('а зараз?', { message_id: 103 }));
          await world.waitForTelegram('sendMessage', /did not pass this message on/, {
            process: worker,
          });
          await world.settle();
          await world.stop(worker);
          expect(continuationRecord(world)).toMatchObject({
            state: 'cancelled',
            taskId: null,
            queue: [],
          });
          expect(scheduledTasks(world)).toEqual([]);
        },
      })
  );

  it(
    '"✖️ Don\'t continue" while the stopping worker writes the scheduled task (its id reserved, the task write held): the press removes it, the stop sees the cancel; no task',
    TIME_OF_DAY_SCENARIO,
    () =>
      run('limit-cancel-at-stop', {
        claude: {
          turns: [
            {
              match: 'зроби звіт',
              steps: [
                ...REPORT_STEPS,
                { planLimit: { resetsIn: FIVE_HOUR_RESET_HOURS * HOUR_SECONDS } },
              ],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.writeJson(S3_PAUSES, { 'state/scheduled/': STOP_TASK_RELEASE });
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          world.enqueueWorker(message('і додай графік', { message_id: 101 }));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
          await world.settle();
          const stopped = world.stop(worker);
          await world.waitFor('the stop writing its scheduled task', (events) =>
            events.some((e) => e.kind === 's3' && e.op === 'put-paused')
          );
          // The task's id is in the record already; the owner presses now (the fast lane takes it)
          expect(continuationRecord(world)).toMatchObject({ state: 'active' });
          world.pressButton(/Don't continue/, 'fast-lane');
          await world.invokeFastLane().result;
          world.writeJson(STOP_TASK_RELEASE, true);
          await stopped;
          expect(continuationRecord(world)).toMatchObject({ state: 'cancelled', queue: [] });
          expect(continuationRecord(world).taskId).toBeTruthy();
          expect(scheduledTasks(world)).toEqual([]);
          expect(sentCount(world, /won't continue by itself/)).toBe(1);
        },
      })
  );

  it(
    '"✖️ Don\'t continue" after the scheduled task fired (handed over, the worker up for it): the continuation dropped, no note to Claude',
    () =>
      run('limit-cancel-handed-over', {
        seed: {
          'state/meta.json': { sessionId: 'golden-old-session', model: 'opus' },
          [`${TRANSCRIPTS_DIR}/golden-old-session.jsonl`]: '{"type":"user"}\n',
          // dev-bot removed the due task before it sent it
          [LIMIT_KEY]: {
            state: 'active',
            limitType: 'five_hour',
            resetsAt: PAST_RESET,
            continueAt: PAST_RESET + MINUTE_SECONDS,
            taskId: CONTINUATION_TASK,
            steps: 2,
            createdAt: new Date().toISOString(),
            queue: [message('і додай графік', { message_id: 101 })],
          },
        },
        drive: async (world, worker) => {
          world.enqueueFastLane({
            callback: { data: `f|lc:${PAST_RESET}`, message_id: LIMIT_LINE_MESSAGE_ID },
            date: nowSeconds(),
          });
          await world.invokeFastLane().result;
          // The task's message reaches the worker after the press
          world.enqueueWorker(scheduledContinuation(world, nowSeconds()));
          await world.settle();
          expect(worker.exitCode).toBeNull();
          expect(continuationPrompts(world)).toEqual([]);
          expect(sentCount(world, /▶️ Limit reset/)).toBe(0);
          expect(sentCount(world, /queued message \(1\) is dropped/)).toBe(1);
          expect(continuationRecord(world)).toMatchObject({ state: 'cancelled', queue: [] });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '"✖️ Don\'t continue" of the worker\'s line received by the worker (a stack without the fast lane: dev-bot gives it every press): cancelled through the shared record, never the stale-question line; the stop leaves no task',
    TIME_OF_DAY_SCENARIO,
    () =>
      run('limit-cancel-in-worker', {
        claude: {
          turns: [
            {
              match: 'зроби звіт',
              steps: [
                ...REPORT_STEPS,
                { planLimit: { resetsIn: FIVE_HOUR_RESET_HOURS * HOUR_SECONDS } },
              ],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          world.enqueueWorker(message('і додай графік', { message_id: 101 }));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
          world.pressButton(/Don't continue/, 'worker');
          await world.waitForTelegram('sendMessage', /queued message \(1\) is dropped/, {
            process: worker,
          });
          world.enqueueWorker(message('а зараз?', { message_id: 103 }));
          await world.waitForTelegram('sendMessage', /did not pass this message on/, {
            process: worker,
          });
          await world.settle();
          await world.stop(worker);
          expect(sentCount(world, /no longer relevant/)).toBe(0);
          expect(continuationRecord(world)).toMatchObject({ state: 'cancelled', queue: [] });
          expect(scheduledTasks(world)).toEqual([]);
        },
      })
  );

  it(
    "/scheduled's cancel in the worker of a continuation's task (the fast lane's refusal left it): the continuation cancelled too, its queue dropped",
    () =>
      run('limit-scheduled-cancel', {
        seed: {
          [LIMIT_KEY]: {
            state: 'active',
            limitType: 'five_hour',
            resetsAt: nowSeconds() + FIVE_HOUR_RESET_HOURS * HOUR_SECONDS,
            continueAt: nowSeconds() + FIVE_HOUR_RESET_HOURS * HOUR_SECONDS + MINUTE_SECONDS,
            taskId: CONTINUATION_TASK,
            steps: 0,
            queueOnly: true,
            createdAt: new Date().toISOString(),
            queue: [message('тест', { message_id: 101 })],
          },
          [`state/scheduled/${CONTINUATION_TASK}.json`]: {
            id: CONTINUATION_TASK,
            dueAt: new Date(
              (nowSeconds() + FIVE_HOUR_RESET_HOURS * HOUR_SECONDS + MINUTE_SECONDS) * 1000
            ).toISOString(),
            timeZone: 'Europe/Warsaw',
            text: "↪️ Send Claude the messages queued during Claude's limit",
          },
        },
        record: { replace: [...RESET_TEXT, DAY_MONTH] },
        drive: async (world, worker) => {
          world.enqueueWorker(message('/scheduled', { message_id: 102 }));
          await world.waitAndPress(/🗑 Cancel 1/, 'worker', { process: worker });
          await world.waitForTelegram('sendMessage', /queued message \(1\) won't go to Claude/, {
            process: worker,
          });
          await world.settle();
          expect(continuationRecord(world)).toMatchObject({ state: 'cancelled', queue: [] });
          expect(scheduledTasks(world)).toEqual([]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the scheduled continuation after the reset: the session restored, the note and the queued message, answered',
    () =>
      run('limit-continuation', {
        seed: {
          'state/meta.json': { sessionId: 'golden-old-session', model: 'opus' },
          [`${TRANSCRIPTS_DIR}/golden-old-session.jsonl`]: '{"type":"user"}\n',
          [LIMIT_KEY]: {
            state: 'active',
            limitType: 'five_hour',
            resetsAt: nowSeconds() - 2 * MINUTE_SECONDS,
            continueAt: nowSeconds() - MINUTE_SECONDS,
            taskId: CONTINUATION_TASK,
            steps: 2,
            createdAt: new Date().toISOString(),
            queue: [message('і додай графік', { message_id: 101 })],
          },
        },
        claude: {
          turns: [
            {
              match: `${CONTINUE_NOTE}.*Queued message 1 of 1.*додай графік`,
              steps: [{ text: 'Звіт готовий, графік додав.' }],
            },
          ],
        },
        drive: async (world, worker) => {
          // dev-bot's scheduled task, handed over by the fast lane (its id names the task)
          world.enqueueWorker(scheduledContinuation(world, nowSeconds()));
          await world.waitForTelegram('sendMessage', /графік додав/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the scheduled continuation of messages the limit refused (the fast lane began it, no task interrupted): "▶️", the messages to answer, no note to continue a task',
    () =>
      run('limit-refused-messages', {
        seed: {
          [LIMIT_KEY]: {
            state: 'active',
            limitType: 'five_hour',
            resetsAt: PAST_RESET,
            continueAt: PAST_RESET + MINUTE_SECONDS,
            taskId: CONTINUATION_TASK,
            steps: 0,
            queueOnly: true,
            createdAt: new Date().toISOString(),
            queue: [
              message('тест', { message_id: 101 }),
              message('і ще одне', { message_id: 102 }),
            ],
          },
        },
        claude: {
          turns: [
            {
              match: `${CONTINUE_NOTE}.*none has been answered.*Queued message 1 of 2.*тест.*Queued message 2 of 2.*і ще одне`,
              steps: [{ text: 'Відповідаю на обидва.' }],
            },
          ],
        },
        drive: async (world, worker) => {
          // dev-bot's scheduled task, handed over by the fast lane (its id names the task)
          world.enqueueWorker(
            message("↪️ Send Claude the messages queued during Claude's limit", {
              message_id: `scheduled-${CONTINUATION_TASK}`,
              handover: true,
            })
          );
          await world.waitForTelegram('sendMessage', /Відповідаю на обидва/, { process: worker });
          expect(sentCount(world, /your queued messages \(2\) go to Claude/)).toBe(1);
          expect(sentCount(world, /continuing the interrupted task/)).toBe(0);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'background tasks under a long limit: no "⏳" for the turns their notifications start; the worker still sleeps and leaves the scheduled task',
    () =>
      run('limit-background', {
        env: { IDLE_TIMEOUT_SECONDS: IDLE_SECONDS },
        claude: {
          turns: [
            { match: 'фоном', steps: [...TWO_BACKGROUND_TASKS, { text: 'Збірка йде у фоні.' }] },
            {
              match: 'зроби звіт',
              steps: [
                ...REPORT_STEPS,
                { planLimit: { ...WEEKLY_LIMIT, endTurn: true } },
                // Claude Code itself starts a turn for a finished background task: refused too
                ...TESTS_FINISHED,
                { planLimit: WEEKLY_LIMIT },
              ],
            },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти збірку фоном'));
          await world.waitForTelegram('sendMessage', /Збірка йде у фоні/, { process: worker });
          world.enqueueWorker(message('зроби звіт'));
          // The build still runs in the background: the worker sleeps anyway
          await world.exited(worker, IDLE_STOP_WAIT_MS);
          expect(workingLines(world)).toBe(2);
          expectScheduledAfterReset(world, WEEKLY_RESET_HOURS);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'background tasks under a limit that resets while the worker is up: no "⏳" for a refused notification turn, continued at the reset',
    () =>
      run('limit-short-background', {
        env: LIMIT_KNOBS,
        claude: {
          turns: [
            { match: 'фоном', steps: [...TWO_BACKGROUND_TASKS, { text: 'Збірка йде у фоні.' }] },
            {
              match: 'зроби звіт',
              steps: [
                ...REPORT_STEPS,
                { planLimit: { ...SHORT_BACKGROUND_LIMIT, endTurn: true } },
                ...TESTS_FINISHED,
                { planLimit: SHORT_BACKGROUND_LIMIT },
              ],
            },
            { match: CONTINUE_NOTE, steps: [{ text: 'Звіт готовий.' }] },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          world.enqueueWorker(message('запусти збірку фоном'));
          await world.waitForTelegram('sendMessage', /Збірка йде у фоні/, { process: worker });
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /Звіт готовий/, { process: worker });
          // "⏳ Working…" of the two owner turns and of the continuation, none for the refused notification turn
          expect(workingLines(world)).toBe(3);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  /**
   * The worker idle, a background task of its own finishing while the limit lasts (live 2026-12-07 11:48): Claude
   * Code's own turn for the notification is the limit's first refusal.
   */
  const backgroundRefused = (cancel: boolean) => ({
    env: LIMIT_KNOBS,
    claude: {
      turns: [
        {
          match: 'фоном',
          steps: [
            ...TWO_BACKGROUND_TASKS,
            { text: 'Збірка йде у фоні.' },
            { endTurn: true },
            ...TESTS_FINISHED,
            { planLimit: { resetsIn: cancel ? 4 : 2 } },
          ],
        },
        {
          match: `${BACKGROUND_CONTINUE_NOTE}.*Background task bg-2 completed.*Queued message 1 of 1.*а тести`,
          steps: [{ text: 'Тести пройшли, збірка ще йде.' }],
        },
      ],
    },
    record: { replace: RESET_TEXT },
    drive: async (world: IntegrationWorld, worker: ChildProcess) => {
      world.enqueueWorker(message('запусти збірку фоном'));
      await world.waitForTelegram(
        'sendMessage',
        /Claude's turn for a background task's result continues by itself/,
        { process: worker }
      );
      expect(continuationRecord(world)).toMatchObject({
        state: 'active',
        steps: 0,
        prompt:
          '[Background task bg-2 completed: Background command "Tests" completed (exit code 0)]',
      });
      expect(continuationRecord(world).queueOnly).toBeUndefined();
      world.enqueueWorker(message('а тести?', { message_id: 101 }));
      await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
      if (cancel) {
        // dev-bot gives the press to the fast lane (the button's data says so)
        world.pressButton(/Don't continue/, 'dev-bot');
        await world.invokeFastLane().result;
        await resetPassed(world);
        await world.settle();
        expect(continuationPrompts(world)).toEqual([]);
        expect(continuationRecord(world)).toMatchObject({ state: 'cancelled', queue: [] });
        expect(scheduledTasks(world)).toEqual([]);
      } else {
        await world.waitForTelegram('sendMessage', /Тести пройшли/, { process: worker });
        expect(continuationPrompts(world)).toHaveLength(1);
        expect(continuationRecord(world)).toMatchObject({ state: 'done' });
      }
      // One "✖️ Don't continue" for the episode; the notification is never the owner's message in the chat log
      expect(limitButtons(world)).toBe(1);
      expect(String(world.s3Snapshot()['state/chat-log.jsonl'])).not.toMatch(
        /"role":"owner"[^\n]*Background task/
      );
    },
  });

  it(
    "Claude's own turn for a background task's result is the limit's first refusal (the worker idle): the line with ✖️, the owner's message queued; at the reset the notification goes to Claude again, with the queue",
    () => run('limit-background-turn', backgroundRefused(false)),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the same, "✖️ Don\'t continue" pressed: nothing reaches Claude after the reset, the queue dropped',
    () => run('limit-background-turn-cancel', backgroundRefused(true)),
    SCENARIO_TIMEOUT_MS
  );
});

/** dev-bot's due scheduled task of the continuation, as it sends it to the fast lane after the reset. */
function dueContinuation(world: IntegrationWorld): Record<string, unknown> {
  return message(
    "[Scheduled task: the owner set it …; it is due now. Do it as if the owner had just written it.]\n\n↪️ Send Claude the messages queued during Claude's limit",
    { message_id: `scheduled-${String(continuationRecord(world).taskId)}` }
  );
}

/** The hand-overs the fast lane asked dev-bot for. */
function handOvers(world: IntegrationWorld): IntegrationEvent[] {
  return world
    .events()
    .filter(
      (e) =>
        e.kind === 'lambda' &&
        (e.payload as Record<string, unknown> | undefined)?.action === 'hand_over'
    );
}

/** The texts of the continuation's queue now. */
function queuedTexts(world: IntegrationWorld): string[] {
  const queue = (continuationRecord(world).queue ?? []) as unknown as { text?: string }[];
  return queue.map((item) => String(item.text));
}

/** One message on the fast lane's queue, handled by one invocation (as dev-bot's forward wakes it). */
async function toFastLane(world: IntegrationWorld, ...messages: Record<string, unknown>[]) {
  for (const queued of messages) world.enqueueFastLane(queued);
  await world.invokeFastLane().result;
}

/**
 * The whole limit flow through the code of both lanes (docs/DEV_WORKER.md, "Claude plan limits"), checked against the
 * owner's rules: the continuation belongs to the lane the limit refused first; "✖️ Don't continue" comes once per
 * episode (later refusals only "📥 Queued"); /scheduled and /agents meanwhile change nothing; after the reset the
 * fast lane's continuation is answered by the fast lane itself (a hand-over only for what needs the worker), the
 * worker's goes to the worker; a new limit after the reset is a new episode, with the button again.
 */
describe.concurrent('integration: the plan limit end to end (both lanes)', () => {
  /** A limit that lasts through a scenario's messages and commands (each fast lane invocation takes a second or two). */
  const EPISODE_SECONDS = 20;
  /** The fast lane's hand-over records in the state bucket. */
  const HAND_OVER_RECORDS = /^fast-lane\/handover\//;
  /** The fast lane's own Claude refused (5 s), then two more owner messages and the commands, while `worker` runs or not. */
  async function fastLaneEpisode(world: IntegrationWorld): Promise<void> {
    await toFastLane(world, message('перше питання', { message_id: 101 }));
    expect(limitButtons(world)).toBe(1);
    expect(continuationRecord(world)).toMatchObject({
      state: 'active',
      lane: 'fast-lane',
      queueOnly: true,
    });
    await toFastLane(world, message('друге питання', { message_id: 102 }));
    const before = JSON.stringify(continuationRecord(world));
    await toFastLane(world, message('/scheduled', { message_id: 103 }));
    await toFastLane(world, message('/agents', { message_id: 104 }));
    expect(JSON.stringify(continuationRecord(world))).toBe(before);
    await toFastLane(world, message('третє питання', { message_id: 105 }));
    expect(sentCount(world, /📥 Queued/)).toBe(2);
    expect(limitButtons(world)).toBe(1);
    expect(queuedTexts(world)).toEqual(['перше питання', 'друге питання', 'третє питання']);
    expect(scheduledTasks(world)).toHaveLength(1);
  }

  /** The fast lane's refusal: its reset long enough for the episode's five invocations to come before it. */
  const FAST_LANE_REFUSAL = {
    turns: [{ match: 'перше питання', steps: [{ planLimit: { resetsIn: EPISODE_SECONDS } }] }],
  };
  /** The fast lane's answers after the reset (a new process: the refusal's turn is not there any more). */
  const AFTER_RESET = (handOverSecond: boolean) => ({
    turns: [
      { match: 'перше питання', steps: [{ text: 'Відповідь на перше.' }] },
      {
        match: 'друге питання',
        steps: handOverSecond
          ? [
              { mcp: 'hand_over', input: { task: 'Do the second request in the repository.' } },
              { text: 'Друге передав воркеру.' },
            ]
          : [{ text: 'Відповідь на друге.' }],
      },
      { match: 'третє питання', steps: [{ text: 'Відповідь на третє.' }] },
      { match: 'четверте', steps: [{ planLimit: { resetsIn: 3600 } }] },
    ],
  });

  /** After the reset: the due task to the fast lane, which answers the queue itself; then a new episode. */
  async function fastLaneAfterReset(
    world: IntegrationWorld,
    worker: ChildProcess | null,
    handOverSecond: boolean
  ): Promise<void> {
    // /agents while the worker runs goes to it: only the hand-overs from now on count
    const handedBefore = handOvers(world).length;
    await resetPassed(world);
    // A running worker never takes the fast lane's continuation by itself
    await world.settle();
    expect(continuationPrompts(world)).toEqual([]);
    expect(continuationRecord(world).state).toBe('active');
    world.writeJson('claude.json', AFTER_RESET(handOverSecond));
    await toFastLane(world, dueContinuation(world));
    await world.waitForTelegram('sendMessage', /Відповідь на третє/);
    expect(sentCount(world, /your queued messages \(3\) go to Claude/)).toBe(1);
    expect(continuationRecord(world)).toMatchObject({ state: 'done', queue: [] });
    expect(scheduledTasks(world)).toEqual([]);
    expect(handOvers(world).length - handedBefore).toBe(handOverSecond ? 1 : 0);
    if (worker) expect(worker.exitCode).toBeNull();
    // A new limit after the reset: a new episode, the button again
    await toFastLane(world, message('четверте', { message_id: 106 }));
    expect(limitButtons(world)).toBe(2);
  }

  it(
    "(b) the fast lane's refusal, the worker asleep: the queue is the fast lane's; after the reset the fast lane answers it itself, no hand-over, no worker start; a new limit shows ✖️ again",
    () =>
      run('limit-e2e-fast-lane-asleep', {
        claude: FAST_LANE_REFUSAL,
        // The hand-overs' records share one placeholder key (<uuid>): their invokes are recorded in order instead
        record: { replace: [...RESET_TEXT, DAY_MONTH], dropS3: [HAND_OVER_RECORDS] },
        drive: async (world, worker) => {
          await world.stop(worker);
          await fastLaneEpisode(world);
          await fastLaneAfterReset(world, null, false);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "(b) the fast lane's refusal, the worker running: the worker does not take it at the reset; the fast lane answers it, one normal hand-over for the message that needs the worker",
    () =>
      run('limit-e2e-fast-lane-running', {
        claude: FAST_LANE_REFUSAL,
        // The hand-overs' records share one placeholder key (<uuid>): their invokes are recorded in order instead
        record: { replace: [...RESET_TEXT, DAY_MONTH], dropS3: [HAND_OVER_RECORDS] },
        drive: async (world, worker) => {
          await world.waitForTelegram('sendMessage', READY, { process: worker });
          await fastLaneEpisode(world);
          await fastLaneAfterReset(world, worker, true);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    '(a)/(c) the worker\'s refusal of the owner\'s turn, the worker running: messages to either lane only "📥", the commands change nothing; at the reset the worker continues with the queue',
    () =>
      run('limit-e2e-worker-running', {
        env: LIMIT_KNOBS,
        claude: {
          turns: [
            {
              match: 'зроби звіт',
              steps: [...REPORT_STEPS, { planLimit: { resetsIn: EPISODE_SECONDS } }],
            },
            {
              match: `${CONTINUE_NOTE}.*Queued message 1 of 2.*друге.*Queued message 2 of 2.*третє`,
              steps: [{ text: 'Звіт готовий, друге й третє теж.' }],
            },
          ],
        },
        record: { replace: [...RESET_TEXT, DAY_MONTH] },
        drive: async (world, worker) => {
          world.enqueueWorker(message('зроби звіт'));
          await world.waitForTelegram('sendMessage', /stopped after 2 steps/, { process: worker });
          expect(continuationRecord(world)).toMatchObject({ lane: 'worker', state: 'active' });
          await toFastLane(world, message('друге', { message_id: 102 }));
          const before = JSON.stringify(continuationRecord(world));
          await toFastLane(world, message('/scheduled', { message_id: 103 }));
          await toFastLane(world, message('/agents', { message_id: 104 }));
          expect(JSON.stringify(continuationRecord(world))).toBe(before);
          world.enqueueWorker(message('третє', { message_id: 105 }));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
          await world.waitFor('two queued', () => queuedTexts(world).length === 2);
          expect(queuedTexts(world)).toEqual(['друге', 'третє']);
          expect(limitButtons(world)).toBe(1);
          await world.waitForTelegram('sendMessage', /друге й третє теж/, { process: worker });
          expect(continuationPrompts(world)).toHaveLength(1);
          expect(continuationRecord(world)).toMatchObject({ state: 'done' });
          expect(scheduledTasks(world)).toEqual([]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "the edge: the fast lane's queue, then the worker's own turn refused in the same episode: the record becomes the worker's (one ✖️, the worker's line only \"📥\"), the worker continues with the queue",
    () =>
      run('limit-e2e-edge', {
        env: LIMIT_KNOBS,
        claude: {
          turns: [
            // The continuation first and the worker's turn before the fast lane's: the worker's prompts carry the fast
            // lane's exchanges (its note), the first unused matching turn answers
            {
              match: `${CONTINUE_NOTE}.*Queued message 1 of 1.*перше питання`,
              steps: [{ text: 'Звіт готовий, на перше питання теж відповів.' }],
            },
            {
              match: 'зроби звіт',
              steps: [...REPORT_STEPS, { planLimit: { resetsIn: EPISODE_SECONDS - 2 } }],
            },
            { match: 'перше питання', steps: [{ planLimit: { resetsIn: EPISODE_SECONDS } }] },
          ],
        },
        record: { replace: RESET_TEXT },
        drive: async (world, worker) => {
          await world.waitForTelegram('sendMessage', READY, { process: worker });
          await toFastLane(world, message('перше питання', { message_id: 101 }));
          expect(continuationRecord(world)).toMatchObject({ lane: 'fast-lane' });
          world.enqueueWorker(message('зроби звіт', { message_id: 102 }));
          await world.waitForTelegram('sendMessage', /📥 Queued/, { process: worker });
          expect(continuationRecord(world)).toMatchObject({ lane: 'worker', steps: 2 });
          expect(limitButtons(world)).toBe(1);
          await world.waitForTelegram('sendMessage', /на перше питання теж відповів/, {
            process: worker,
          });
          expect(continuationPrompts(world)).toHaveLength(1);
          expect(continuationRecord(world)).toMatchObject({ state: 'done' });
          expect(scheduledTasks(world)).toEqual([]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );
});

const STEPS_ANSWER = 'All steps done.';
/** The step records of the bucket. */
const stepRecords = (world: IntegrationWorld): TurnStepsRecord[] =>
  Object.entries(world.s3Snapshot())
    .filter(([key]) => key.startsWith(TURN_STEPS.KEY_PREFIX))
    .map(([, value]) => value as TurnStepsRecord);
/** A turn of the main agent with every kind of step, a subagent's messages between them. */
const STEPS_TURN = [
  {
    tool: 'Bash',
    input: {
      command: 'npm test &&\nnpm run lint',
      description: 'Run the checks',
      timeout: 600_000,
    },
    result: '\u001b[32mPASS\u001b[0m all',
  },
  { tool: 'Bash', input: { command: 'gh auth token' }, result: `token: ${PRINTED_TOKEN}` },
  { waitFor: STEPS_RELEASE },
  {
    tool: 'Edit',
    input: { file_path: '/repo/a.ts', old_string: 'one', new_string: 'two' },
    result: 'The file has been updated.',
  },
  { tool: 'Bash', input: { command: 'exit 1' }, result: 'Exit code 1', isError: true },
  {
    message: {
      type: 'assistant',
      parent_tool_use_id: 'toolu_agent',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_sub', name: 'Bash', input: { command: 'sub' } }],
      },
    },
  },
  {
    message: {
      type: 'user',
      parent_tool_use_id: 'toolu_agent',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_sub', content: 'sub output' }],
      },
    },
  },
  {
    tool: 'Agent',
    input: { description: 'Look around', subagent_type: 'Explore', prompt: 'Find the tests' },
    result: [
      { type: 'text', text: 'Found 3.' },
      { type: 'image', source: {} },
    ],
  },
  { text: STEPS_ANSWER },
];

/** The files the turn whose details are opened waits for, in order. */
const OPEN_RELEASE = {
  STEPS: 'release-first-steps',
  CALL: 'release-call',
  RESULT: 'release-result',
  END: 'release-end',
} as const;
/** Five finished steps (more than a page holds), one that takes its time, the answer. */
const OPEN_TURN = [
  { waitFor: OPEN_RELEASE.STEPS },
  ...Array.from({ length: 5 }, (_, i) => ({
    tool: 'Bash',
    input: { command: `echo ${i + 1}` },
    result: 'o'.repeat(1_500),
  })),
  { waitFor: OPEN_RELEASE.CALL },
  {
    message: {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_build',
            name: 'Bash',
            input: { command: 'npm run build' },
          },
        ],
      },
    },
  },
  { waitFor: OPEN_RELEASE.RESULT },
  {
    message: {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_build', content: 'built' }],
      },
    },
  },
  { waitFor: OPEN_RELEASE.END },
  { text: STEPS_ANSWER },
];

describe.concurrent('integration: the step details of a turn', () => {
  it(
    '"🔍 Details" under every status from the first step on, the record with the secrets masked, no step of a subagent',
    () =>
      run('step-details', {
        claude: { turns: [{ match: 'steps', steps: STEPS_TURN }] },
        drive: async (world, worker) => {
          world.enqueueWorker(message('do the steps'));
          await world.waitFor(
            'the record of the running turn',
            () => stepRecords(world).some(({ finished }) => !finished),
            { process: worker }
          );
          world.writeJson(STEPS_RELEASE, {});
          await world.waitForTelegram('sendMessage', new RegExp(STEPS_ANSWER), { process: worker });
          const [record] = stepRecords(world);
          expect(record).toMatchObject({ finished: true });
          expect(record.steps.map(({ n, name, status }) => [n, name, status])).toEqual([
            [1, 'Bash', 'ok'],
            [2, 'Bash', 'ok'],
            [3, 'Edit', 'ok'],
            [4, 'Bash', 'error'],
            [5, 'Agent', 'ok'],
          ]);
          expect(JSON.stringify(record)).not.toContain(PRINTED_TOKEN);
          // Every edit of the status names the button again (Telegram drops the ones an edit leaves out)
          const edits = world
            .telegram()
            .filter(
              ({ method, body }) => method === 'editMessageText' && /⏳|✅/.test(String(body.text))
            )
            .filter(({ body }) => !/\d{1,2}:\d{2}$/.test(String(body.text)));
          expect(edits.length).toBeGreaterThan(0);
          for (const { body } of edits) {
            // A running turn's press is the worker's, an ended one's the fast lane's
            const lane = /⏳/.test(String(body.text)) ? '' : 'f|';
            expect(JSON.stringify(body.reply_markup)).toContain(
              `"${lane}steps:${record.turnId}:new"`
            );
          }
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'opened while the turn runs: redraws itself, hidden, opened again, open under the final status; then the fast lane turns its pages and hides it while the worker sleeps',
    () =>
      run('step-details-open', {
        claude: { turns: [{ match: 'steps', steps: OPEN_TURN }] },
        drive: async (world, worker) => {
          const options = { process: worker };
          const shown = (count: number, pattern: RegExp) =>
            world.waitFor(
              `details ${count} with ${pattern}`,
              () => {
                const texts = richTexts(world);
                return texts.length === count && pattern.test(texts[count - 1]);
              },
              options
            );
          world.enqueueWorker(message('do the steps'));
          await world.waitForTelegram('sendMessage', /⏳ Working…/, options);
          await world.settle();
          world.writeJson(OPEN_RELEASE.STEPS, {});
          await world.waitForTelegram('editMessageText', /⏳ Working… step 1/, options);
          await world.settle();
          expect(world.pressButton(/🔍 Details/, 'dev-bot')).toMatch(/^steps:[a-z0-9-]+:new$/);
          await shown(1, /step 5.*5\. Bash[^"]*✅/s);
          // A new step, then its result: each shows by itself
          world.writeJson(OPEN_RELEASE.CALL, {});
          await shown(2, /step 6.*6\. Bash[^"]*⏳/s);
          world.writeJson(OPEN_RELEASE.RESULT, {});
          await shown(3, /6\. Bash[^"]*✅.*built/s);
          expect(world.pressButton(/✖️ Hide/, 'dev-bot')).toMatch(/^steps:[a-z0-9-]+:hide$/);
          await world.waitForTelegram('editMessageText', /⏳ Working… step 6/, options);
          await world.settle();
          world.pressButton(/🔍 Details/, 'dev-bot');
          await shown(4, /6\. Bash/);
          world.writeJson(OPEN_RELEASE.END, {});
          await world.waitForTelegram('sendMessage', new RegExp(STEPS_ANSWER), options);
          await shown(5, /✅ Done in.*steps 5–6 of 6/s);
          await world.settle();
          await world.stop(worker);

          // The buttons of the message as sent, the record as written
          expect(world.pressButton(/◀️/, 'dev-bot')).toMatch(/^f\|steps:[a-z0-9-]+:0$/);
          await world.invokeFastLane().result;
          await shown(6, /✅ Done in.*steps 1–4 of 6/s);
          expect(world.pressButton(/✖️ Hide/, 'dev-bot')).toMatch(/^f\|steps:[a-z0-9-]+:hide$/);
          await world.invokeFastLane().result;
          const [closed] = world
            .telegram()
            .filter(({ body }) => String(body.text).startsWith('✅ Done in'));
          expect(JSON.stringify(closed.body.reply_markup)).toMatch(/"f\|steps:[a-z0-9-]+:new"/);
          expect(richTexts(world)).toHaveLength(6);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'Telegram refuses the rich message: one document for the press, the plain line and its button stay',
    () =>
      run('step-details-refused', {
        // The document goes beside the plain line, not before it
        record: { sideBySide: [[/⏳ Working… step 5/, /"sendDocument"/]] },
        canned: {
          'telegram.json': {
            failures: [
              {
                method: 'editMessageText',
                rich: true,
                status: 400,
                description: 'Bad Request: rich messages are not available',
              },
            ],
          },
        },
        claude: { turns: [{ match: 'steps', steps: OPEN_TURN }] },
        drive: async (world, worker) => {
          const options = { process: worker };
          world.enqueueWorker(message('do the steps'));
          await world.waitForTelegram('sendMessage', /⏳ Working…/, options);
          await world.settle();
          world.writeJson(OPEN_RELEASE.STEPS, {});
          await world.waitForTelegram('editMessageText', /⏳ Working… step 1/, options);
          await world.settle();
          world.pressButton(/🔍 Details/, 'dev-bot');
          await world.waitForTelegram('sendDocument', /steps: 5/, options);
          await world.settle();
          for (const file of Object.values(OPEN_RELEASE)) world.writeJson(file, {});
          await world.waitForTelegram('sendMessage', new RegExp(STEPS_ANSWER), options);
          expect(richTexts(world)).toHaveLength(1);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the session breaks in the turn: its message gets a last edit, whose button works from then on',
    () =>
      run('step-details-session-lost', {
        // The last edit goes in the background, after the record's last write
        record: { sideBySide: [[/The Claude session is restarting/, /"text":"⚠️ Finished with/]] },
        claude: {
          turns: [
            {
              match: 'steps',
              steps: [
                { waitFor: OPEN_RELEASE.STEPS },
                { tool: 'Bash', input: { command: 'ls' } },
                { waitFor: OPEN_RELEASE.END },
                { throw: 'the process is gone' },
              ],
            },
          ],
        },
        drive: async (world, worker) => {
          const options = { process: worker };
          world.enqueueWorker(message('do the steps'));
          await world.waitForTelegram('sendMessage', /⏳ Working…/, options);
          await world.settle();
          world.writeJson(OPEN_RELEASE.STEPS, {});
          await world.waitForTelegram('editMessageText', /⏳ Working… step 1/, options);
          await world.settle();
          world.writeJson(OPEN_RELEASE.END, {});
          await world.waitForTelegram('editMessageText', /⚠️ Finished with an error/, options);
          await world.settle();
          expect(world.pressButton(/🔍 Details/, 'dev-bot')).toMatch(/^f\|steps:/);
          await world.invokeFastLane().result;
          expect(richTexts(world)).toEqual([expect.stringContaining('⚠️ Finished with an error')]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'both lanes: the press of the button the worker sent opens the record it wrote, also while the worker sleeps',
    () =>
      run('step-details-e2e', {
        // Which step the running status shows depends on how fast Telegram answered its first message
        record: { dropTelegram: [/⏳ Working… step/] },
        claude: { turns: [{ match: 'steps', steps: STEPS_TURN }] },
        drive: async (world, worker) => {
          world.writeJson(STEPS_RELEASE, {});
          world.enqueueWorker(message('do the steps'));
          await world.waitForTelegram('sendMessage', new RegExp(STEPS_ANSWER), { process: worker });
          await world.settle();
          await world.stop(worker);
          // dev-bot's routing by the button's own data, then the fast lane on the same bucket
          expect(world.pressButton(/🔍 Details/, 'dev-bot')).toMatch(/^f\|steps:[a-z0-9-]+:new$/);
          await world.invokeFastLane().result;
          const [shown, ...more] = richTexts(world);
          expect(more).toEqual([]);
          for (const text of [
            'npm test &&\\nnpm run lint',
            'timeout 10m',
            '- one\\n+ two',
            'Found 3.',
          ])
            expect(shown).toContain(text);
          expect(shown).not.toContain(PRINTED_TOKEN);
          expect(shown).not.toContain('sub output');
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'the record cannot be written: no button, the turn as usual',
    () =>
      run('step-details-not-saved', {
        canned: { 's3-failures.json': { [`put ${TURN_STEPS.KEY_PREFIX}`]: S3_DENIED } },
        claude: {
          turns: [
            { match: 'steps', steps: [{ tool: 'Bash', input: { command: 'ls' } }, { text: 'ok' }] },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('do the steps'));
          await world.waitForTelegram('sendMessage', /^ok$/, { process: worker });
          const last = world.telegram().filter(({ body }) => /steps: 1/.test(String(body.text)));
          expect(last.map(({ body }) => body.reply_markup)).toEqual([undefined]);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a stack without the fast lane: the running worker answers the presses itself',
    () =>
      run('step-details-in-worker', {
        claude: {
          turns: [
            { match: 'steps', steps: [{ tool: 'Bash', input: { command: 'ls' } }, { text: 'ok' }] },
          ],
        },
        drive: async (world, worker) => {
          world.enqueueWorker(message('do the steps'));
          await world.waitForTelegram('sendMessage', /^ok$/, { process: worker });
          await world.settle();
          const data = world.pressButton(/🔍 Details/, 'worker');
          await world.waitFor('the details', () => richTexts(world).length > 0, {
            process: worker,
          });
          // A press of the running turn's button (no prefix) that arrives once the turn is over: from the record too
          const [turnId] = stepRecords(world).map((record) => record.turnId);
          expect(data).toBe(`f|steps:${turnId}:new`);
          world.enqueueWorker({
            callback: { data: `steps:${turnId}:hide`, message_id: 1 },
            date: nowSeconds(),
          });
          const done = () =>
            world.telegram().filter(({ body }) => /steps: 1/.test(String(body.text)));
          await world.waitFor('the plain line', () => done().length === 2, { process: worker });
          expect(JSON.stringify(done()[1].body.reply_markup)).toContain(data);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );
});

/** A side project's record in the bucket now (null: none). */
function projectRecordOf(world: IntegrationWorld, name: string): ProjectRecord | null {
  return (world.s3Snapshot()[`projects/index/${name}.json`] as ProjectRecord | undefined) ?? null;
}

/** The files of a side project in the bucket now. */
function savedFiles(world: IntegrationWorld, name: string): string[] {
  const prefix = `projects/files/${name}/`;
  return Object.keys(world.s3Snapshot())
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

/** A side project of an earlier run in the bucket: its record and two files. */
function seededProject(name: string, patch: Partial<ProjectRecord> = {}): Record<string, unknown> {
  const time = new Date(Date.now() - DAY_MS).toISOString();
  return {
    [`projects/index/${name}.json`]: {
      name,
      title: `Project ${name}`,
      description: 'A zoom from space to the street.',
      documented: true,
      state: 'draft',
      createdAt: time,
      updatedAt: time,
      expiresAt: new Date(Date.now() + DAY_MS).toISOString(),
      files: 2,
      bytes: 90,
      executable: ['run.sh'],
      ...patch,
    },
    [`projects/files/${name}/PROJECT.md`]: `# Project ${name}\n\nA zoom from space to the street.\n`,
    [`projects/files/${name}/run.sh`]: '#!/bin/sh\necho one\n',
  };
}

/** One answered message of the owner, and the saves after it (the session's, then the side projects'). */
async function answered(
  world: IntegrationWorld,
  worker: ChildProcess,
  text: string,
  id: number
): Promise<void> {
  const answers = () => sentCount(world, /^golden ok$/);
  const before = answers();
  world.enqueueWorker(message(text, { message_id: id }));
  await world.waitFor(`the answer to ${text}`, () => answers() > before, { process: worker });
  await world.settle();
}

/** The side projects (docs/DEV_WORKER.md, "Side projects"): saved by the worker's code, opened only when needed. */
describe.concurrent('integration: side projects', () => {
  /** Uploads of the side projects' files, by the CLI. */
  const uploads = (world: IntegrationWorld): number =>
    world.events().filter((e) => e.kind === 's3' && String(e.key).startsWith('projects/files/'))
      .length;

  it(
    'a new folder is a draft without any command; the worker is killed; the next one downloads nothing, opens it on demand and saves the changes with a deletion; kept for good',
    () =>
      run('side-project', {
        drive: async (world, worker) => {
          world.writeProject('video/PROJECT.md', '# Milky Way\n\nFrom space to the street.\n');
          world.writeProject('video/src/zoom.py', 'print(1)\n');
          world.writeProject('video/notes.txt', 'temporary\n');
          world.writeProject('video/.projectignore', 'segments\n');
          world.writeProject('video/segments/1.mp4', 'made again');
          world.writeProject('video/.env', 'KEY=secret-value');
          await answered(world, worker, 'make a video', 101);
          expect(projectRecordOf(world, 'video')).toMatchObject({ state: 'draft', files: 4 });
          expect(sentCount(world, /“Milky Way” is saved as a draft until 14 Dec/)).toBe(1);
          expect(sentCount(world, /look like secrets and are not saved: \.env/)).toBe(1);
          await world.stop(worker, 'SIGKILL');
          // The next worker has a new disk
          rmSync(world.projectPath(), { recursive: true });

          await nextRun(
            world,
            async () => world.startWorker(),
            async (second) => {
              await world.waitFor('the second start', () => sentCount(world, READY) === 2, {
                process: second,
              });
              await world.settle();
              expect(existsSync(world.projectPath())).toBe(false);
              expect(await world.project('open', 'video')).toContain('home/projects/video');
              expect(existsSync(world.projectPath('video', 'segments'))).toBe(false);
              const before = uploads(world);
              await answered(world, second, 'what is in it', 102);
              expect(uploads(world)).toBe(before);
              world.writeProject('video/src/zoom.py', 'print(2) # better\n');
              rmSync(world.projectPath('video', 'notes.txt'));
              await answered(world, second, 'make it better', 103);
              expect(savedFiles(world, 'video')).toEqual([
                '.projectignore',
                'PROJECT.md',
                'src/zoom.py',
              ]);
              expect(await world.project('keep', 'video')).toBe('kept for good: video');
            }
          );
          expect(projectRecordOf(world, 'video')).toMatchObject({ state: 'kept', files: 3 });
          expect(JSON.stringify(world.s3Snapshot())).not.toContain('secret-value');
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'at the start: a draft past its 7 days is deleted (told once, restorable), one still in use stays although its files are old, a project past its 30 days is removed',
    () =>
      run('side-project-expired', {
        seed: {
          ...seededProject('over', { expiresAt: new Date(Date.now() - HOUR_MS).toISOString() }),
          ...seededProject('used', { createdAt: new Date(Date.now() - 60 * DAY_MS).toISOString() }),
          ...seededProject('gone', {
            state: 'deleted',
            restoreTo: 'draft',
            expiresAt: undefined,
            deletedAt: new Date(Date.now() - 31 * DAY_MS).toISOString(),
          }),
        },
        drive: async (world, worker) => {
          await world.waitForTelegram('sendMessage', /1 draft of a side project expired/, {
            process: worker,
          });
          await world.settle();
          expect(projectRecordOf(world, 'over')?.state).toBe('deleted');
          expect(savedFiles(world, 'over')).toHaveLength(2);
          expect(projectRecordOf(world, 'used')?.state).toBe('draft');
          expect(projectRecordOf(world, 'gone')).toBeNull();
          expect(savedFiles(world, 'gone')).toEqual([]);
          await expect(world.project('open', 'over')).rejects.toThrow(/project restore over first/);
          expect(await world.project('restore', 'over')).toMatch(/^restored: over/);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a broken download is never open: the save after it deletes nothing; the next try opens the project; a folder of the same name made here is another project',
    () =>
      run('side-project-broken-download', {
        seed: {
          ...seededProject('video'),
          ...seededProject('site', {
            state: 'kept',
            updatedAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
          }),
        },
        drive: async (world, worker) => {
          world.writeJson('s3-failures.json', { 'skip projects/files/video/run.sh': {} });
          await expect(world.project('open', 'video')).rejects.toThrow(/1 of 2 files downloaded/);
          expect(existsSync(world.projectPath('video'))).toBe(false);
          world.writeProject('site/index.html', '<p>another site</p>');
          await answered(world, worker, 'open the video', 101);
          expect(savedFiles(world, 'video')).toEqual(['PROJECT.md', 'run.sh']);
          expect(savedFiles(world, 'site')).toEqual(['PROJECT.md', 'run.sh']);
          expect(savedFiles(world, 'site-2')).toEqual(['index.html']);
          expect(sentCount(world, /saved as “site-2”: “site” is another project/)).toBe(1);
          world.writeJson('s3-failures.json', {});
          await world.project('open', 'video');
          expect(statSync(world.projectPath('video', 'run.sh')).mode & 0o100).toBeTruthy();
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    "deleted with the owner's buttons in the fast lane while it is open: the worker's saves do not bring it back; restored, they go on",
    () =>
      run('side-project-deleted-open', {
        seed: seededProject('video'),
        // The two lanes write the pinned status and the shared records side by side
        record: { dropS3: [/fast-lane\//, /state\/status\.json/] },
        drive: async (world, worker) => {
          await world.project('open', 'video');
          const press = async (button: RegExp): Promise<void> => {
            expect(world.pressButton(button, 'dev-bot')).toMatch(/^f\|proj:/);
            await toFastLane(world);
          };
          await toFastLane(world, message('/projects', { message_id: 102 }));
          await press(/^1$/);
          await press(/^🗑 Delete$/);
          await press(/Yes, delete/);
          expect(projectRecordOf(world, 'video')?.state).toBe('deleted');
          world.writeProject('video/run.sh', '#!/bin/sh\necho changed\n');
          await answered(world, worker, 'go on', 103);
          expect(projectRecordOf(world, 'video')?.state).toBe('deleted');
          expect(world.s3Snapshot()['projects/files/video/run.sh']).toContain('echo one');
          await press(/Restore/);
          await answered(world, worker, 'go on again', 104);
          expect(projectRecordOf(world, 'video')?.state).toBe('draft');
          expect(world.s3Snapshot()['projects/files/video/run.sh']).toContain('echo changed');
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'over the size limit: the small files are saved, the owner is asked once; after the press the large ones too',
    () =>
      run('side-project-limit', {
        env: { PROJECT_SIZE_LIMIT_BYTES: '2048' },
        record: { dropS3: [/fast-lane\//, /state\/status\.json/] },
        drive: async (world, worker) => {
          world.writeProject('video/zoom.py', 'print(1)\n');
          world.writeProject('video/out/film.mp4', 'x'.repeat(4096));
          await answered(world, worker, 'render it', 101);
          expect(savedFiles(world, 'video')).toEqual(['zoom.py']);
          world.writeProject('video/zoom.py', 'print(22)\n');
          await answered(world, worker, 'once more', 102);
          expect(sentCount(world, /“video” is over 2 KB.*out \(4 KB\)/)).toBe(1);
          world.pressButton(/Save the large files too/, 'dev-bot');
          await toFastLane(world);
          await answered(world, worker, 'and now', 103);
          expect(savedFiles(world, 'video')).toEqual(['out/film.mp4', 'zoom.py']);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'a side project that cannot be saved: told once, the session is saved all the same, and the stop saves the project once it works again',
    () =>
      run('side-project-failed-save', {
        drive: async (world, worker) => {
          world.writeJson('s3-failures.json', { 'put projects/files/': {} });
          world.writeProject('video/zoom.py', 'print(1)\n');
          await answered(world, worker, 'start', 101);
          await answered(world, worker, 'go on', 102);
          expect(sentCount(world, /Side project “video” is not saved/)).toBe(1);
          expect(savedFiles(world, 'video')).toEqual([]);
          expect(world.s3Snapshot()['state/meta.json']).toMatchObject({
            sessionId: 'golden-session-1',
          });
          world.writeJson('s3-failures.json', {});
          // The stop's own save
          await world.stop(worker);
          expect(savedFiles(world, 'video')).toEqual(['zoom.py']);
          expect(sentCount(world, /“video” is saved as a draft/)).toBe(1);
        },
      }),
    SCENARIO_TIMEOUT_MS
  );
});

describe.concurrent('integration: /simlimit in the worker', () => {
  it(
    "the template's own stack: the simulated window in both copies and one line; off writes the off state to both (no delete)",
    () =>
      run('simlimit-own-stack', {
        env: TEMPLATE_STACK,
        drive: async (world, worker) => {
          world.enqueueWorker(message('/simlimit 5h 2'));
          await world.waitForTelegram('sendMessage', /Simulated 5-hour limit/, { process: worker });
          world.enqueueWorker({ ...message('/simlimit off'), handover: true });
          await world.waitForTelegram('sendMessage', /Simulated limit off/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );

  it(
    'any other stack: not a command, the text goes to Claude as any other message',
    () =>
      run('simlimit-other-stack', {
        claude: { turns: [{ match: 'simlimit', steps: [{ text: 'No such command here.' }] }] },
        drive: async (world, worker) => {
          world.enqueueWorker(message('/simlimit 5h 2'));
          await world.waitForTelegram('sendMessage', /No such command here/, { process: worker });
        },
      }),
    SCENARIO_TIMEOUT_MS
  );
});

/** The main scenarios with the chat language set to Ukrainian: the texts of the Ukrainian catalogue. */
describe.concurrent('integration: worker in Ukrainian', () => {
  for (const [name, title, scenario] of [
    ['message', 'answers a message and saves the session on SIGTERM', SCENARIO_MESSAGE],
    ['voice', 'a voice message: transcribed, answered in text and voice', SCENARIO_VOICE],
    [
      'question',
      'a question with buttons: the pressed option goes back to Claude',
      SCENARIO_QUESTION,
    ],
    [
      'report-commands',
      '/agents with no subagents, /context, /status, /plans, /scheduled, /background',
      SCENARIO_REPORT_COMMANDS,
    ],
  ] as const)
    it(
      title,
      () => run(`uk/${name}`, { ...scenario, seed: { ...scenario.seed, ...UK_SETTINGS } }),
      SCENARIO_TIMEOUT_MS
    );
});
