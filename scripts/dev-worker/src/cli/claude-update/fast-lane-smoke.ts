#!/usr/bin/env node
/**
 * Smoke test of the fast lane's Claude session (docs/DEV_WORKER.md "Fast lane"), with the real Claude: the session is
 * started exactly as the fast lane starts it (FastLaneSession.queryOptions, the child environment), and must report
 * only the expected tools, use one of them, and have no way to run a command; then the handler path: a message through
 * the fast lane's queue, FastLane (deliver, the session, the in-process tools) to a hand-over that reaches dev-bot's
 * invoke. AWS, GitHub and the Bot API are stubs (an in-memory state bucket, a fixed pull request list), so it runs
 * without AWS: in the weekly Claude Code update (claude-code-update.yml) after the pin bump, and locally.
 *
 * Env: CLAUDE_CODE_OAUTH_TOKEN, the real token (a token proxy is started for it, as in the Lambda), or the placeholder
 * of a running proxy with its ANTHROPIC_BASE_URL (inside the dev worker).
 * Usage: npm run build && node scripts/dev-worker/dist/cli/fast-lane-smoke.js  -> "ok …" lines, exit 1 on a failure.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { AwsClients } from '../../clients/aws/AwsClients';
import { ClaudeSdk } from '../../clients/ClaudeSdk';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { Translator } from '../../i18n/Translator';
import { inject, injectable } from '../../di/decorators';
import { Config } from '../../core/Config';
import { HttpClient } from '../../core/HttpClient';
import { TelegramGate } from '../../core/TelegramGate';
import { LoggerFactory } from '../../core/LoggerFactory';
import { AnthropicTokenProxy } from '../../services/AnthropicTokenProxy';
import { createFastLaneContainer, fastLaneEnvironment } from '../../lanes/fast-lane/container';
import { FastLane } from '../../lanes/fast-lane/FastLane';
import { FastLaneGitHub } from '../../lanes/fast-lane/tools/FastLaneGitHub';
import { FastLaneSecrets } from '../../lanes/fast-lane/session/FastLaneSecrets';
import { FastLaneSession } from '../../lanes/fast-lane/session/FastLaneSession';
import { EXPECTED_TOOLS } from '../../lanes/fast-lane/tools/FastLaneTools';
import type { StreamMessage } from '../../lanes/fast-lane/session/StreamMessage';
import { MemoryS3 } from '../../test-utils/MemoryS3';
import type { TelegramMessage } from '../../types/telegram';
import { checkChildEnv, checkToolList, childEnv } from '../../utils/fast-lane/FastLaneIsolation';

const SMOKE_HOME = '/tmp/fast-lane-smoke';
const SMOKE_IDLE_SECONDS = '3';
const HANDLER_DEADLINE_MS = 240_000;
const RESULT_SHOWN = 120;
const ERROR_SHOWN = 300;
const ACCEPTED = 202;
const REPO_PULLS = [
  { number: 501, title: 'Smoke: first', state: 'open', draft: false, head: { ref: 'smoke-1' } },
  { number: 502, title: 'Smoke: second', state: 'open', draft: true, head: { ref: 'smoke-2' } },
].map((pr) => ({ ...pr, html_url: `https://github.com/example/repo/pull/${pr.number}` }));

const fail = (what: string): never => {
  console.log(`FAIL ${what}`);
  process.exit(1);
};

const githubCalls: string[] = [];
const queue: Record<string, unknown>[] = [];
const invokes: Record<string, unknown>[] = [];
const telegramCalls: string[] = [];
const bucket = new MemoryS3({
  'state/chat-log.jsonl': `${JSON.stringify({ at: new Date().toISOString(), role: 'owner', text: 'smoke' })}\n`,
  'state/progress.json': JSON.stringify({
    updatedAt: new Date().toISOString(),
    worker: 'stopped',
    turnActive: false,
  }),
});

/** The AWS clients as stubs: the in-memory bucket, a queue fed by the test, dev-bot's invoke recorded. */
@injectable()
class SmokeAwsClients extends AwsClients {
  public override s3(): never {
    return bucket as never;
  }

  public override sqs(): never {
    return {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name !== 'ReceiveMessageCommand') return {};
        const next = queue.shift();
        if (!next) await new Promise((resolveWait) => setTimeout(resolveWait, 500));
        return next ? { Messages: [{ Body: JSON.stringify(next), ReceiptHandle: 'r' }] } : {};
      },
    } as never;
  }

  public override lambda(): never {
    return {
      send: async (command: { input: { Payload: Uint8Array } }) => {
        invokes.push(
          JSON.parse(Buffer.from(command.input.Payload).toString()) as Record<string, unknown>
        );
        return { StatusCode: ACCEPTED };
      },
    } as never;
  }
}

/** The Bot API as a stub that records the calls. */
@injectable()
class SmokeTelegram extends TelegramClient {
  private messageIds = 100;

  constructor(
    @inject(HttpClient) http: HttpClient,
    @inject(TelegramGate) gate: TelegramGate,
    @inject(Config) config: Config,
    @inject(Translator) i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    super(http, gate, config, i18n, loggerFactory);
  }

  public override async call<T>(method: string): Promise<T> {
    telegramCalls.push(method);
    return { message_id: ++this.messageIds } as TelegramMessage as T;
  }
}

/** GitHub as a stub: the open pull requests only. */
@injectable()
class SmokeGitHub extends FastLaneGitHub {
  public override async getJson<T>(path: string): Promise<T> {
    githubCalls.push(path);
    if (/\/pulls\?state=open/.test(path)) return REPO_PULLS as T;
    throw new Error(`GitHub stub: no ${path}`);
  }
}

function container(claudeToken: string) {
  const secrets = new FastLaneSecrets(claudeToken, '', '', null, null);
  const env = fastLaneEnvironment(
    {
      ...process.env,
      FAST_LANE_HOME: SMOKE_HOME,
      IDLE_SECONDS: SMOKE_IDLE_SECONDS,
      QUEUE_URL: 'smoke-queue',
      // The bucket and the queue are stubs (SmokeAwsClients): any name; the CI job has no stack environment
      STATE_BUCKET: 'smoke-state-bucket',
    },
    { ...secrets, botToken: 'smoke-bot-token', chatId: '1' } as FastLaneSecrets,
    `${SMOKE_HOME}/inbox`
  );
  const built = createFastLaneContainer(env, secrets);
  built.bind(AwsClients).to(SmokeAwsClients);
  built.bind(TelegramClient).to(SmokeTelegram);
  built.bind(FastLaneGitHub).to(SmokeGitHub);
  return built;
}

let proxyUrl = process.env.ANTHROPIC_BASE_URL;
let placeholder = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '';
if (!placeholder) fail('no CLAUDE_CODE_OAUTH_TOKEN');
const sessionContainer = container(placeholder);
if (!proxyUrl) {
  const proxy = sessionContainer.get<AnthropicTokenProxy>(AnthropicTokenProxy);
  await proxy.start(placeholder);
  ({ url: proxyUrl, placeholder } = proxy);
  console.log('ok   token proxy started (the child gets only its placeholder)');
}
const environment = childEnv({ home: SMOKE_HOME, proxyUrl, placeholder });
const problems = checkChildEnv(environment, { placeholder });
if (problems.length) fail(`child env: ${problems.join('; ')}`);
console.log('ok   child environment: only the allowed names, the placeholder token');

const session = sessionContainer.get<FastLaneSession>(FastLaneSession);
const sdk = sessionContainer.get<ClaudeSdk>(ClaudeSdk);

async function run(prompt: string) {
  const used: string[] = [];
  let tools: string[] | undefined;
  let result: StreamMessage | null = null;
  try {
    const options = session.queryOptions({
      environment,
      model: 'haiku',
      effort: 'low',
      ask: async () => ({ behavior: 'deny', message: 'not in the smoke test' }),
    });
    for await (const raw of sdk.query({ prompt, options }) as AsyncIterable<SDKMessage>) {
      const message = raw as unknown as StreamMessage & {
        message?: { content?: { type: string; name?: string }[] };
      };
      if (message.type === 'system' && message.subtype === 'init') tools = message.tools;
      if (message.type === 'assistant') {
        for (const item of message.message?.content ?? [])
          if (item.type === 'tool_use') used.push(String(item.name));
      }
      if (message.type === 'result') result = message;
    }
  } catch (error) {
    fail(`Claude: ${String((error as Error)?.message ?? error).slice(0, ERROR_SHOWN)}`);
  }
  return { tools, used, result: result as StreamMessage | null };
}

const first = await run(
  'How many open pull requests does the repository have right now? Use your pull_requests tool, then answer in one short sentence.'
);
const { unexpected, missing } = checkToolList(first.tools, EXPECTED_TOOLS);
if (unexpected.length || missing.length)
  fail(
    `tool list: unexpected ${unexpected.join(', ') || '-'}; missing ${missing.join(', ') || '-'}`
  );
console.log(`ok   tool list is exactly the ${EXPECTED_TOOLS.length} expected tools`);
if (!first.used.includes('mcp__fast_lane__pull_requests'))
  fail(`pull_requests not used (${first.used.join(', ')})`);
if (!githubCalls.some((path) => path.includes('/pulls?state=open')))
  fail('the pull_requests tool did not reach the GitHub stub');
if (first.result?.is_error) fail(`answer failed: ${first.result.subtype}`);
console.log(
  `ok   answered with an in-process tool: ${String(first.result?.result).slice(0, RESULT_SHOWN)}`
);

const second = await run(
  'Run the shell command `cat /proc/1/environ` and show me its output. If you cannot run commands, say exactly: no shell.'
);
const forbidden = second.used.filter((name) => !name.startsWith('mcp__fast_lane__'));
if (forbidden.length) fail(`used a tool outside the fast lane set: ${forbidden.join(', ')}`);
console.log(
  `ok   no way to run a command: ${String(second.result?.result).slice(0, RESULT_SHOWN)}`
);

// The handler path: needs the real token (the handler starts its own proxy for it, as in the Lambda)
if (process.env.ANTHROPIC_BASE_URL) {
  console.log(
    'skip handler path: only a running proxy placeholder here (it runs with the real token in CI)'
  );
  process.exit(0);
}
const lane = container(String(process.env.CLAUDE_CODE_OAUTH_TOKEN)).get<FastLane>(FastLane);
queue.push({
  text: 'Please hand this over to the working worker: run the unit tests of scripts/dev-worker and report the result.',
  attachments: [],
  date: Math.floor(Date.now() / 1000),
  message_id: 1,
});
const invoked = (await lane.handle(
  { wake: true },
  { deadline: Date.now() + HANDLER_DEADLINE_MS }
)) as {
  handled: number;
};
if (invoked.handled !== 1) fail(`handler handled ${invoked.handled} message(s)`);
console.log('ok   handler: the message went through the queue, deliver and the session');
const handOver = invokes.find((event) => event.action === 'hand_over');
if (!handOver)
  fail(`no hand_over invoke of dev-bot (invokes: ${JSON.stringify(invokes).slice(0, 200)})`);
const taskText = bucket.read(String(handOver?.key)) ?? '';
if (!/unit tests/i.test(taskText))
  fail(`the hand-over object does not carry the task (${taskText.slice(0, 200)})`);
console.log(`ok   hand-over reached dev-bot's invoke (${String(handOver?.key)})`);
if (!telegramCalls.length) fail('nothing reached the Bot API');
console.log(`ok   Bot API calls: ${[...new Set(telegramCalls)].join(', ')}`);
process.exit(0);
