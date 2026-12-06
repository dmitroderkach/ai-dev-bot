/**
 * Integration tests of the worker (the ECS task): each starts the worker process against the fakes, drives it through
 * its queue (the owner's messages, button presses, control messages from the fast lane) and SIGTERM, and compares the
 * normalized record (Bot API calls, Claude calls, the state bucket afterwards) with its fixture. INTEGRATION_UPDATE=1
 * records the fixtures from the code under test (tests/README.md).
 */
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { fixture } from './fixture';
import { IntegrationWorld, nowSeconds } from './harness';
import type { RecordOptions } from './types';

/** The worker's start line, in English (the default) or Ukrainian (the scenarios run in that chat language). */
const READY = /The worker is ready|Робочий воркер готовий/;
/** The chat language of the "in Ukrainian" runs (state/settings.json, as Settings.ts reads it). */
const UK_SETTINGS = { 'state/settings.json': { shared: { language: 'uk' } } };
const SCENARIO_TIMEOUT_MS = 90_000;
const WAIT_MS = 30_000;
const IDLE_SECONDS = '1';
/** The idle stop: the idle time, then the next idle check (LIMITS_CHECK_MS, shortened by the harness) and the save. */
const IDLE_STOP_WAIT_MS = 20_000;

/** A seeded project directory of Claude Code's transcripts (as the worker saves them). */
const TRANSCRIPTS_DIR = 'transcripts/-home-worker-example-project';

interface WorkerScenario {
  /** State bucket objects before the start (key → JSON or text). */
  seed?: Record<string, unknown>;
  /** The scripted Claude (tests/fakes/claude-agent-sdk.mjs). */
  claude?: Record<string, unknown>;
  google?: Record<string, unknown>;
  files?: Record<string, string>;
  env?: Record<string, string>;
  record?: RecordOptions;
  /** Drive the running worker; resolve when the scenario is done (SIGTERM follows unless it exited). */
  drive: (world: IntegrationWorld, worker: ChildProcess) => Promise<void>;
}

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
    throw new Error(`${String(error)}\n--- worker log ---\n${world.workerLog().slice(-6000)}`);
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
    'a voice message: transcribed, answered in text and voice',
    () => run('voice', SCENARIO_VOICE),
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
    "/language in the worker: the chat switched, the owner chat's menu set in that language",
    () =>
      run('language', {
        drive: async (world, worker) => {
          world.enqueueWorker(message('/language uk'));
          // The menu is set before the line that the language changed
          await world.waitForTelegram('sendMessage', /Мова чату: Українська/, { process: worker });
          await languageNoteTaken(world, worker);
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
