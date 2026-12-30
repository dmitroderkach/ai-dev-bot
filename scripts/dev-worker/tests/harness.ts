/**
 * Integration test harness (tests/README.md): runs a lane of the dev worker as a real process against the fakes in
 * tests/fakes (Telegram, S3, SQS, Lambda, Secrets Manager, Transcribe, Google, GitHub, the geocoder, a scripted Claude), drives it through its
 * public boundaries (the worker's SQS queue and signals, the fast lane's Lambda handler and queue), and turns what it
 * did into a normalized record that is compared with a fixture. The same fixtures replay against the refactored code:
 * INTEGRATION_WORKER_ENTRY / INTEGRATION_FAST_LANE_ENTRY point the harness at another entry point.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CLOCK_ENV } from './clock';
import { installClock } from './fakes/clock.mjs';
import { FAST_LANE } from '../src/constants/fastLane';
import { LIMIT_SIMULATION } from '../src/constants/limits';
import { STATE_KEYS } from '../src/constants/state';
import { TURN_STEPS } from '../src/constants/turnSteps';
import { botCommands, menuHash } from '../src/services/chat/ChatMenu';
import type { MetaFile, SettingsFile } from '../src/types/settings';
import type { TurnStepsRecord } from '../src/types/turnSteps';
import { resolveSettings, SETTINGS_KEY } from '../src/utils/Settings';
import type {
  IntegrationEvent,
  IntegrationRecord,
  RecordOptions,
  TelegramCall,
  WaitOptions,
} from './types';

// The test's own times (a message's date, a seeded reset, Claude Code's limit text) on the lanes' pinned timeline
installClock(CLOCK_ENV);

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKES = join(HERE, 'fakes');
const PRELOAD = join(FAKES, 'preload.mjs');
const FAST_LANE_RUNNER = join(HERE, 'run-fast-lane.mjs');
/** The `project` command of the image, run from the repository (project.sh and the build's CLI). */
const PROJECT_ENV = {
  PROJECT_COMMAND: resolve(HERE, '../project.sh'),
  PROJECT_CLI: resolve(HERE, '../dist/cli/project.js'),
};

/** The entry points under test: the build by default; INTEGRATION_*_ENTRY points the harness at another one. */
export const WORKER_ENTRY = resolve(
  HERE,
  process.env.INTEGRATION_WORKER_ENTRY ?? '../dist/lanes/worker/main.js'
);
export const FAST_LANE_ENTRY = resolve(
  HERE,
  process.env.INTEGRATION_FAST_LANE_ENTRY ?? '../dist/lanes/fast-lane/handler.js'
);

export const BUCKET = 'golden-state-bucket';
export const WORKER_QUEUE = 'golden-worker-queue.fifo';
export const FAST_LANE_QUEUE = 'golden-fast-lane-queue.fifo';
export const CHAT_ID = 4242;
export const OWNER_ID = 4242;
/** A longer text of a rich message is recorded by its start and its length. */
const RICH_TEXT_RECORDED_MAX = 400;
const RICH_TEXT_RECORDED_START = 60;
const QUEUE_URL = (name: string) => `https://sqs.eu-central-1.amazonaws.com/000000000000/${name}`;

const POLL_MS = 20;
const DEFAULT_WAIT_MS = 20_000;
const STOP_WAIT_MS = 30_000;
/**
 * Quiet time, with no child process running, that counts as "the process is done reacting": longer than the lanes'
 * shortened debounces (LANE_TIMINGS) and the in-process steps between two recorded calls.
 */
const SETTLE_MS = 400;
/**
 * The lanes' timers, shortened through their env knobs (the defaults hold in production): the debounced redraw of the
 * pinned status and write of the progress record, and the worker's idle check. What they do is the same, only sooner,
 * so a scenario waits for them in a fraction of the time.
 */
const LANE_TIMINGS = {
  STATUS_DEBOUNCE_MS: '100',
  PROGRESS_DEBOUNCE_MS: '100',
  LIMITS_CHECK_MS: '100',
} as const;
/**
 * The fast lane's idle end (FAST_LANE.IDLE_SECONDS, 10 s in production): long enough for a button press of a scenario
 * to reach its queue (the harness polls every POLL_MS, the queue fake answers an empty receive within 50 ms).
 */
const FAST_LANE_IDLE_SECONDS = '1';
/** The prefix of the fast lane's buttons, by which dev-bot routes a press to it (dev_bot.py FAST_LANE_CALLBACK_PREFIX). */
const FAST_LANE_CALLBACK_PREFIX = 'f|';
/** Where a press goes: a lane's queue, or the one dev-bot's routing picks. */
export type PressRoute = 'worker' | 'fast-lane' | 'dev-bot';

/** A throwaway service account (the fast lane and voice sign Google JWTs with it; the fake accepts any). */
function fakeServiceAccount(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return JSON.stringify({
    type: 'service_account',
    project_id: 'golden-project',
    client_email: 'golden@golden-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    token_uri: 'https://oauth2.googleapis.com/token',
  });
}

let serviceAccount: string | undefined;

/** One scenario's world: the directory every fake reads and writes, and helpers to drive and observe it. */
export class IntegrationWorld {
  public readonly root: string;
  private enqueued = 0;

  constructor() {
    this.root = mkdtempSync(join(tmpdir(), 'integration-'));
    for (const dir of [
      's3',
      `sqs/${WORKER_QUEUE}`,
      `sqs/${FAST_LANE_QUEUE}`,
      'home/example-project/.git',
      'telegram-files',
    ]) {
      mkdirSync(join(this.root, dir), { recursive: true });
    }
    writeFileSync(join(this.root, 'events.jsonl'), '');
    serviceAccount ??= fakeServiceAccount();
    this.writeJson('secrets.json', {
      claude_code_oauth_token: 'sk-ant-oat01-golden-real-token',
      telegram_bot_token: 'golden-bot-token',
      telegram_chat_id: String(CHAT_ID),
      github_read_token: 'golden-github-read',
      google_tts_api_key: serviceAccount,
    });
  }

  /** A file of the scenario (claude.json, github.json, google.json, lambda.json, …). */
  public writeJson(name: string, value: unknown): void {
    writeFileSync(join(this.root, name), JSON.stringify(value, null, 2));
  }

  /**
   * The owner chat's menu the fast lane set last (FAST_LANE.CHAT_MENU_KEY) is seeded as current before an invocation
   * (for the chat language in the bucket and the invocation's repository), as a running stack has it, so a scenario's
   * record shows no menu call; a scenario about the menu turns it off. The seeded object is the harness's: kept out of
   * the record (`chatMenuSeeded`).
   */
  public seedChatMenu = true;
  public chatMenuSeeded = false;

  /** An object of the state bucket before the run. */
  public seedS3(key: string, value: unknown): void {
    const file = join(this.root, 's3', key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  }

  /** A file the owner sent (Telegram getFile / download). */
  public seedTelegramFile(fileId: string, content: string | Buffer): void {
    writeFileSync(join(this.root, 'telegram-files', `files_${fileId}`), content);
  }

  /** A message on the worker's queue (as dev-bot puts it there). */
  public enqueueWorker(body: Record<string, unknown>): void {
    this.enqueue(WORKER_QUEUE, body);
  }

  /** A message on the fast lane's queue (as dev-bot puts it there). */
  public enqueueFastLane(body: Record<string, unknown>): void {
    this.enqueue(FAST_LANE_QUEUE, body);
  }

  private enqueue(queue: string, body: Record<string, unknown>): void {
    const name = `${String(++this.enqueued).padStart(4, '0')}.json`;
    // Written aside, then renamed: the lane's fake receive lists *.json and must never read a half-written message
    const file = join(this.root, 'sqs', queue, name);
    writeFileSync(`${file}.tmp`, JSON.stringify(body));
    renameSync(`${file}.tmp`, file);
  }

  /**
   * The owner presses a button: the newest Bot API message (sent or edited) with a button whose text matches; the
   * press goes to the lane's queue as dev-bot puts it there ({ callback: { data, message_id }, date }). `dev-bot`: the
   * queue dev-bot's routing picks in a stack with the fast lane (modules/stack/lambda/dev_bot.py, callback: data with
   * the fast lane's prefix to the fast lane, any other to the worker).
   */
  public pressButton(pattern: RegExp, lane: PressRoute = 'worker'): string {
    const events = this.events()
      .filter((e) => e.kind === 'telegram')
      .reverse();
    for (const event of events) {
      const body = (event.body ?? {}) as Record<string, unknown>;
      if (!body.reply_markup) continue;
      const markup = (
        typeof body.reply_markup === 'string' ? JSON.parse(body.reply_markup) : body.reply_markup
      ) as { inline_keyboard?: { text: string; callback_data?: string }[][] };
      const button = (markup.inline_keyboard ?? []).flat().find((b) => pattern.test(b.text));
      if (!button?.callback_data) continue;
      const messageId = Number(event.messageId ?? body.message_id);
      const press = {
        callback: { data: button.callback_data, message_id: messageId },
        date: nowSeconds(),
      };
      const to =
        lane === 'dev-bot'
          ? button.callback_data.startsWith(FAST_LANE_CALLBACK_PREFIX)
            ? 'fast-lane'
            : 'worker'
          : lane;
      if (to === 'worker') this.enqueueWorker(press);
      else this.enqueueFastLane(press);
      return button.callback_data;
    }
    throw new Error(`integration: no button ${pattern} in the chat`);
  }

  /** Wait for a message with a button matching `pattern`, then press it. */
  public async waitAndPress(
    pattern: RegExp,
    lane: PressRoute = 'worker',
    options: WaitOptions = {}
  ): Promise<string> {
    await this.waitFor(
      `button ${pattern}`,
      (events) =>
        events.some(
          (e) =>
            e.kind === 'telegram' &&
            JSON.stringify((e.body as Record<string, unknown>)?.reply_markup ?? '').includes(
              'callback_data'
            ) &&
            buttonTexts((e.body as Record<string, unknown>)?.reply_markup).some((text) =>
              pattern.test(text)
            )
        ),
      options
    );
    return this.pressButton(pattern, lane);
  }

  /** Every event the fakes recorded so far. */
  public events(): IntegrationEvent[] {
    const text = readFileSync(join(this.root, 'events.jsonl'), 'utf8');
    // Complete lines only: a lane process may be appending the last one right now (a half line once failed a run with
    // "Unterminated string in JSON")
    return text
      .slice(0, text.lastIndexOf('\n') + 1)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as IntegrationEvent);
  }

  /** The Bot API calls so far. */
  public telegram(): TelegramCall[] {
    return this.events()
      .filter((event) => event.kind === 'telegram')
      .map((event) => ({
        method: String(event.method),
        body: (event.body ?? {}) as Record<string, unknown>,
      }));
  }

  /** Wait until `check` holds for the recorded events (polled), or fail after the timeout. */
  public async waitFor(
    description: string,
    check: (events: IntegrationEvent[]) => boolean,
    { timeoutMs = DEFAULT_WAIT_MS, process: child }: WaitOptions = {}
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (check(this.events())) return;
      if (child && child.exitCode !== null) {
        throw new Error(
          `integration: process exited (${child.exitCode}) while waiting for ${description}`
        );
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    throw new Error(`integration: timed out waiting for ${description}`);
  }

  /**
   * Wait until nothing new was recorded for `quietMs` and no child process of the lane runs (the process finished
   * reacting; tests/fakes/processes.mjs records them).
   */
  public async settle(quietMs = SETTLE_MS, timeoutMs = DEFAULT_WAIT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let count = -1;
    let since = Date.now();
    while (Date.now() < deadline) {
      const events = this.events();
      if (events.length !== count || runningChildren(events) > 0) {
        count = events.length;
        since = Date.now();
      } else if (Date.now() - since >= quietMs) return;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  /** Wait for a Bot API call whose text (or caption) matches. */
  public waitForTelegram(
    method: string,
    pattern: RegExp,
    options: WaitOptions = {}
  ): Promise<void> {
    return this.waitFor(
      `${method} ${pattern}`,
      (events) =>
        events.some(
          (e) =>
            e.kind === 'telegram' &&
            e.method === method &&
            pattern.test(
              String(
                (e.body as Record<string, unknown>)?.text ??
                  (e.body as Record<string, unknown>)?.caption ??
                  ''
              )
            )
        ),
      options
    );
  }

  /** The environment both lanes share. */
  public baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      PATH: `${join(FAKES, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: join(this.root, 'home'),
      TMPDIR: join(this.root, 'home'),
      NODE_OPTIONS: `--import ${PRELOAD}`,
      INTEGRATION_ROOT: this.root,
      AWS_REGION: 'eu-central-1',
      AWS_ACCESS_KEY_ID: 'golden',
      AWS_SECRET_ACCESS_KEY: 'golden',
      STATE_BUCKET: BUCKET,
      GITHUB_REPO: 'example-owner/example-project',
      PROJECT_NAME: 'example-project',
      NAME_PREFIX: 'example-project-prod',
      DEV_BOT_FUNCTION: 'example-project-prod-dev-bot',
      DEV_OPS_FUNCTION: 'example-project-prod-dev-ops',
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      ...CLOCK_ENV,
      ...LANE_TIMINGS,
      ...PROJECT_ENV,
      ...extra,
    };
  }

  /** Claude runs `project …` on the worker: its answer; a refusal rejects with its text. */
  public async project(...args: string[]): Promise<string> {
    const env = this.baseEnv();
    const { stdout } = await promisify(execFile)(PROJECT_ENV.PROJECT_COMMAND, args, { env });
    return stdout.trim();
  }

  /** A path under ~/projects on the worker's disk. */
  public projectPath(...path: string[]): string {
    return join(this.root, 'home', 'projects', ...path);
  }

  /** Claude writes a file of a side project (`<folder>/<path>`). */
  public writeProject(path: string, text: string): void {
    const file = this.projectPath(path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  /** Start the worker (ECS task entry) against this world. */
  public startWorker(extra: Record<string, string> = {}): ChildProcess {
    const env = this.baseEnv({
      QUEUE_URL: QUEUE_URL(WORKER_QUEUE),
      TELEGRAM_BOT_TOKEN: 'golden-bot-token',
      TELEGRAM_CHAT_ID: String(CHAT_ID),
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-golden-real-token',
      GOOGLE_TTS_API_KEY: serviceAccount ?? '',
      CLAUDE_HOME: join(this.root, 'home'),
      CLAUDE_MODEL: 'opus',
      UP_AT: '0',
      IDLE_TIMEOUT_SECONDS: '600',
      ...extra,
    });
    // The working copy of the repository it serves (the fake git clones nothing): another one than the example's too
    const repoName = String(env.GITHUB_REPO ?? '').split('/')[1];
    if (repoName) mkdirSync(join(this.root, 'home', repoName, '.git'), { recursive: true });
    const child = spawn(process.execPath, [WORKER_ENTRY], {
      cwd: join(this.root, 'home'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = join(this.root, 'worker.log');
    child.stdout?.on('data', (chunk) => writeFileSync(log, chunk, { flag: 'a' }));
    child.stderr?.on('data', (chunk) => writeFileSync(log, chunk, { flag: 'a' }));
    return child;
  }

  /** SIGTERM (as ECS StopTask) and wait for the exit. */
  public async stop(
    child: ChildProcess,
    signal: NodeJS.Signals = 'SIGTERM'
  ): Promise<number | null> {
    if (hasExited(child)) return child.exitCode;
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    child.kill(signal);
    const timer = setTimeout(() => child.kill('SIGKILL'), STOP_WAIT_MS);
    const code = await exited;
    clearTimeout(timer);
    return code;
  }

  /** Wait for the process to exit by itself (idle stop, a crash). */
  public async exited(child: ChildProcess, timeoutMs = DEFAULT_WAIT_MS): Promise<number | null> {
    if (hasExited(child)) return child.exitCode;
    return new Promise((resolveExit, reject) => {
      const timer = setTimeout(
        () => reject(new Error('integration: the process did not exit')),
        timeoutMs
      );
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
  }

  /** The worker's log (for a failing test's message). */
  public workerLog(): string {
    const file = join(this.root, 'worker.log');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  }

  /**
   * One fast lane invocation (the Lambda handler) in its own process: resolves with the handler's result. Messages
   * enqueued before (or while) it runs are received through the fake SQS.
   */
  public invokeFastLane(
    event: Record<string, unknown> = { wake: true },
    extra: Record<string, string> = {}
  ): { process: ChildProcess; result: Promise<unknown> } {
    const env = this.baseEnv({
      QUEUE_URL: QUEUE_URL(FAST_LANE_QUEUE),
      ONCALL_SECRET_ARN: 'arn:aws:secretsmanager:eu-central-1:000000000000:secret:golden',
      FAST_LANE_HOME: join(this.root, 'fast-lane-home'),
      IDLE_SECONDS: FAST_LANE_IDLE_SECONDS,
      TRUSTED_GITHUB_LOGINS: 'example-owner',
      ...extra,
    });
    this.seedCurrentChatMenu(String(env.GITHUB_REPO ?? ''));
    const child = spawn(
      process.execPath,
      [FAST_LANE_RUNNER, FAST_LANE_ENTRY, JSON.stringify(event)],
      {
        cwd: this.root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    const log = join(this.root, 'fast-lane.log');
    let out = '';
    child.stdout?.on('data', (chunk) => {
      out += String(chunk);
      writeFileSync(log, chunk, { flag: 'a' });
    });
    child.stderr?.on('data', (chunk) => writeFileSync(log, chunk, { flag: 'a' }));
    const result = new Promise<unknown>((resolveResult, reject) => {
      child.once('exit', (code) => {
        const line = out.split('\n').find((l) => l.startsWith('INTEGRATION_RESULT '));
        if (code === 0 && line) resolveResult(JSON.parse(line.slice('INTEGRATION_RESULT '.length)));
        else
          reject(
            new Error(`integration: fast lane exited ${code}\n${this.fastLaneLog().slice(-4000)}`)
          );
      });
    });
    return { process: child, result };
  }

  public fastLaneLog(): string {
    const file = join(this.root, 'fast-lane.log');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  }

  /** The normalized record of the run (what the fixture holds). */
  public record(options: RecordOptions = {}): IntegrationRecord {
    return buildRecord(this, options);
  }

  /** The menu the fast lane would set (FastLaneChatMenu), seeded as the one it set last (`seedChatMenu`). */
  private seedCurrentChatMenu(repo: string): void {
    const file = (key: string) => join(this.root, 's3', key);
    if (!this.seedChatMenu || existsSync(file(FAST_LANE.CHAT_MENU_KEY))) return;
    const read = <T>(key: string): T | null =>
      existsSync(file(key)) ? (JSON.parse(readFileSync(file(key), 'utf8')) as T) : null;
    const { language } = resolveSettings(
      read<SettingsFile>(SETTINGS_KEY),
      read<MetaFile>(STATE_KEYS.META)
    ).shared;
    const simulation = repo.trim().toLowerCase() === LIMIT_SIMULATION.TEMPLATE_REPOSITORY;
    this.seedS3(FAST_LANE.CHAT_MENU_KEY, { hash: menuHash(botCommands(language, simulation)) });
    this.chatMenuSeeded = true;
  }

  /** The state bucket now: key → JSON (parsed) or text; binary objects as their size class. */
  public s3Snapshot(): Record<string, unknown> {
    const base = join(this.root, 's3');
    const out: Record<string, unknown> = {};
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    for (const file of walk(base).sort()) {
      const key = relative(base, file).split('\\').join('/');
      const buffer = readFileSync(file);
      const text = buffer.toString('utf8');
      if (looksBinary(buffer)) out[key] = '<binary>';
      else {
        try {
          out[key] = JSON.parse(text);
        } catch {
          out[key] = text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
        }
      }
    }
    return out;
  }

  public cleanup(): void {
    if (!process.env.INTEGRATION_KEEP) rmSync(this.root, { recursive: true, force: true });
  }
}

/** The process ended: by itself (an exit code) or by a signal (e.g. a scenario's SIGKILL). */
function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Bytes that are not text (a control byte other than tab / newline / carriage return in the first 2 KB). */
function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 2048).some((byte) => byte < 9 || (byte > 13 && byte < 32));
}

/** Child processes of the lane started and not yet ended. */
function runningChildren(events: IntegrationEvent[]): number {
  const running = new Set<unknown>();
  for (const event of events) {
    if (event.kind === 'process-start') running.add(event.id);
    else if (event.kind === 'process-end') running.delete(event.id);
  }
  return running.size;
}

/** Seconds since the epoch (the `date` of a queue message). */
export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Claude Code's refusal text of a plan limit (`window`: "5-hour", "weekly"), its reset `hoursAhead` from now on the
 * hour, written as Claude Code writes it in UTC: "resets 3pm (UTC)", or with the date beyond a day ("resets Dec 10, 7am
 * (UTC)").
 */
export function claudeLimitText(window: string, hoursAhead: number): string {
  const hourMs = 3_600_000;
  const reset = new Date(Math.floor(Date.now() / hourMs + hoursAhead) * hourMs);
  const withDate = hoursAhead > 24;
  const when = reset
    .toLocaleString('en-US', {
      timeZone: 'UTC',
      hour12: true,
      hour: 'numeric',
      ...(withDate ? { month: 'short', day: 'numeric' } : {}),
    })
    .replace(/[ \u202f]([AP]M)/i, (_all, half: string) => half.toLowerCase());
  return `You've hit your ${window} limit · resets ${when} (UTC)`;
}

/** The texts of a reply markup's buttons. */
function buttonTexts(markup: unknown): string[] {
  const parsed = (typeof markup === 'string' ? JSON.parse(markup) : markup) as {
    inline_keyboard?: { text: string }[][];
  } | null;
  return (parsed?.inline_keyboard ?? []).flat().map((b) => b.text);
}

/** Buttons of a reply markup as [text, callback data] rows. */
function buttons(markup: unknown): unknown {
  const keyboard = (
    markup as { inline_keyboard?: { text: string; callback_data?: string; url?: string }[][] }
  )?.inline_keyboard;
  if (!keyboard) return undefined;
  return keyboard.map((row) => row.map((b) => [b.text, b.callback_data ?? b.url ?? null]));
}

/** `value` with its long texts recorded by their start and their length. */
function withShortTexts(value: unknown): unknown {
  if (typeof value === 'string')
    return value.length > RICH_TEXT_RECORDED_MAX
      ? `${value.slice(0, RICH_TEXT_RECORDED_START)}… (${value.length} characters in all)`
      : value;
  if (Array.isArray(value)) return value.map(withShortTexts);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withShortTexts(item)])
    );
  return value;
}

function telegramEntry(call: TelegramCall): Record<string, unknown> {
  const body = call.body;
  const entry: Record<string, unknown> = { method: call.method };
  for (const key of [
    'text',
    'caption',
    'parse_mode',
    'disable_notification',
    'callback_query_id',
    'emoji',
  ] as const) {
    if (body[key] !== undefined) entry[key] = body[key];
  }
  // A rich message's blocks as sent
  const rich = body.rich_message as { blocks?: unknown } | undefined;
  if (rich) entry.rich_message = withShortTexts(rich);
  if (body.reply_markup !== undefined) {
    const markup =
      typeof body.reply_markup === 'string' ? JSON.parse(body.reply_markup) : body.reply_markup;
    entry.buttons = buttons(markup);
  }
  for (const key of ['voice', 'document', 'photo', 'audio'] as const) {
    if (body[key] !== undefined) entry[key] = (body[key] as { file?: string })?.file ?? '<file>';
  }
  if (body.reaction !== undefined) entry.reaction = body.reaction;
  if (body.commands !== undefined) entry.commands = body.commands;
  if (body.scope !== undefined) entry.scope = body.scope;
  return entry;
}

/** The fast lane's record of the chat menu it set last (FAST_LANE.CHAT_MENU_KEY), as a key and as a write. */
const CHAT_MENU_KEY_PATTERN = /(^|\s)fast-lane\/chat-menu\.json$/;

/** Methods whose calls depend on timing only (typing indicators), left out of the record. */
const TIMING_ONLY = new Set(['sendChatAction']);

/**
 * The pinned status message is redrawn on timers and debounces: of its edits only the last one (the state at the end
 * of the run) is kept. A status edit is an edit of a pinned message id whose text ends with the time it was updated
 * ("… updated 21:05"): each lane process numbers its messages from the same start, so another message of an earlier
 * invocation (a /language menu) can share a pinned status's id.
 */
function withoutIntermediateStatusEdits(events: IntegrationEvent[]): IntegrationEvent[] {
  const pinned = new Set(
    events
      .filter((e) => e.kind === 'telegram' && e.method === 'pinChatMessage')
      .map((e) => Number((e.body as Record<string, unknown>)?.message_id))
  );
  const isStatusEdit = (e: IntegrationEvent) =>
    e.kind === 'telegram' &&
    e.method === 'editMessageText' &&
    pinned.has(Number((e.body as Record<string, unknown>)?.message_id)) &&
    /\d{1,2}:\d{2}$/.test(String((e.body as Record<string, unknown>)?.text ?? ''));
  const last = events.findLastIndex(isStatusEdit);
  return events.filter((e, index) => !isStatusEdit(e) || index === last);
}

/** The calls sent side by side in their recorded order (RecordOptions.sideBySide). */
function inRecordedOrder(
  entries: Record<string, unknown>[],
  pairs: NonNullable<RecordOptions['sideBySide']>
): Record<string, unknown>[] {
  const ordered = [...entries];
  const matches = (index: number, pattern: RegExp) => pattern.test(JSON.stringify(ordered[index]));
  for (let i = 0; i + 1 < ordered.length; i++) {
    if (pairs.some(([first, second]) => matches(i, second) && matches(i + 1, first)))
      [ordered[i], ordered[i + 1]] = [ordered[i + 1], ordered[i]];
  }
  return ordered;
}

function buildRecord(world: IntegrationWorld, given: RecordOptions): IntegrationRecord {
  // The menu the harness seeded is not the scenario's (IntegrationWorld.seedChatMenu)
  const options: RecordOptions = world.chatMenuSeeded
    ? { ...given, dropS3: [...(given.dropS3 ?? []), CHAT_MENU_KEY_PATTERN] }
    : given;
  const events = withoutIntermediateStatusEdits(world.events());
  const calls = events
    .filter((e) => e.kind === 'telegram' && !TIMING_ONLY.has(String(e.method)))
    .map((e) => ({
      ...telegramEntry({
        method: String(e.method),
        body: (e.body ?? {}) as Record<string, unknown>,
      }),
      // A call Telegram failed (tests/fakes/fetch.mjs, telegram.json): its status
      ...(e.failed !== undefined ? { failed: e.failed } : {}),
    }))
    .filter(
      (entry) =>
        !(options.dropTelegram ?? []).some((pattern) => pattern.test(JSON.stringify(entry)))
    );
  const telegram = inRecordedOrder(calls, options.sideBySide ?? []);
  const claude = events
    .filter((e) => e.kind.startsWith('claude-'))
    .map(({ at: _at, pid: _pid, ...rest }) => rest);
  const lambda = events
    .filter((e) => e.kind === 'lambda')
    .map(({ at: _at, pid: _pid, ...rest }) => rest);
  const other = events
    .filter((e) =>
      [
        'github',
        'google',
        'geocoding',
        'transcribe',
        'telegram-file',
        'fetch-blocked',
        'sqs-send',
      ].includes(e.kind)
    )
    .map(({ at: _at, pid: _pid, ...rest }) => rest);
  const snapshot = world.s3Snapshot();
  const s3 = Object.fromEntries(
    Object.entries(snapshot)
      .filter(([key]) => !(options.dropS3 ?? []).some((pattern) => pattern.test(key)))
      .map(([key, value]) => [
        key,
        key.startsWith(TURN_STEPS.KEY_PREFIX) ? withoutMs(value) : value,
      ])
  );
  // Which keys were written or deleted during the run (a set: the order of background writes varies)
  const s3Written = [
    ...new Set(
      events
        .filter((e) => e.kind === 's3' && e.op !== 'put-conflict')
        .map((e) => `${String(e.op)} ${String(e.key)}`)
        .filter((entry) => !(options.dropS3 ?? []).some((pattern) => pattern.test(entry)))
    ),
  ].sort();
  const record = normalize(
    withTurnNumbers({ telegram, claude, lambda, other, s3, s3Written }, events),
    world.root
  );
  // The scenario's own placeholders (a date format only its texts show)
  let text = JSON.stringify(record);
  for (const [pattern, placeholder] of options.replace ?? [])
    text = text.replace(pattern, placeholder);
  return JSON.parse(text) as IntegrationRecord;
}

/** A turn's step record with the time each step took as a placeholder. */
function withoutMs(value: unknown): unknown {
  const record = value as Partial<TurnStepsRecord>;
  if (!Array.isArray(record?.steps)) return value;
  return {
    ...record,
    steps: record.steps.map((step) => ({ ...step, ms: step.ms === null ? null : '<ms>' })),
  };
}

/** The random turn ids (step records, their buttons) by their order: `<turn-1>`, `<turn-2>`, … */
function withTurnNumbers(record: IntegrationRecord, events: IntegrationEvent[]): IntegrationRecord {
  const ids = new Set<string>();
  for (const event of events) {
    const key = String(event.kind === 's3' ? event.key : '');
    if (key.startsWith(TURN_STEPS.KEY_PREFIX))
      ids.add(key.slice(TURN_STEPS.KEY_PREFIX.length).replace(/\.json$/, ''));
  }
  let text = JSON.stringify(record);
  for (const [index, id] of [...ids].entries()) text = text.replaceAll(id, `<turn-${index + 1}>`);
  const numbered = JSON.parse(text) as IntegrationRecord;
  return { ...numbered, s3Written: numbered.s3Written.sort() };
}

/** Placeholders for what differs from run to run (times, ids, paths, durations). */
export function normalize(value: unknown, root: string): unknown {
  const text = JSON.stringify(normalizeEpochNumbers(value))
    .split(root)
    .join('<root>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}%3A\d{2}%3A\d{2}(\.\d+)?Z/g, '<time>')
    .replace(
      /(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{1,2} [A-Z][a-z]+ \d{4}/g,
      '<date>'
    )
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    // Scheduled task ids (src/utils/schedule/ScheduledRecords.ts newTaskId: the creation time and a random number)
    .replace(/(?<!\d)\d{8}T\d{6}-\d{1,6}(?!\d)/g, '<task-id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}(-\d{2})?/g, '<stamp>')
    .replace(/(?<!\d)1[6-9]\d{8}(\d{3})?(?!\d)/g, '<epoch>')
    // Not a part of callback data (`f|q:<random id>:0.0`: a random base-36 id such as `62813s` is no duration)
    .replace(/(?<![\p{L}\d:])\d+(\.\d+)?\s?(ms|s|с|сек|хв|min|год|h)(?![\p{L}\d:])/gu, '<dur>')
    .replace(/(?<!\d)\d{1,2}:\d{2}(:\d{2})?(?!\d)/g, '<hh:mm>')
    .replace(/(?<!\d)\d{2}\.\d{2}(\.\d{4})?(?!\d)/g, '<dd.mm>')
    .replace(/(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g, '<date>');
  return normalizeCallbackIds(JSON.parse(text));
}

/** Epoch-like numbers (seconds or milliseconds of 2020-2033) as a placeholder. */
const EPOCH_SECONDS = { MIN: 1_577_836_800, MAX: 2_000_000_000 } as const;
const MS_PER_SECOND = 1000;

function normalizeEpochNumbers(value: unknown): unknown {
  if (typeof value === 'number') {
    const seconds = value > EPOCH_SECONDS.MAX ? value / MS_PER_SECOND : value;
    return Number.isInteger(value) && seconds >= EPOCH_SECONDS.MIN && seconds <= EPOCH_SECONDS.MAX
      ? '<epoch>'
      : value;
  }
  if (Array.isArray(value)) return value.map(normalizeEpochNumbers);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeEpochNumbers(item)])
    );
  }
  return value;
}

/**
 * A generated id inside callback data ("p:1tt3h:bypass"; src/services/chat/Interactions.ts: a sequence number and 4 random base36
 * characters): base36 with a digit, at least 5 characters (option values such as "400k" are shorter).
 */
const GENERATED_ID = /^(?=.*\d)[0-9a-z]{5,10}$/;

/** Button callback data with generated ids replaced (the ids differ per run, the shape does not). */
function normalizeCallbackIds(value: unknown): unknown {
  if (Array.isArray(value)) {
    // A button: [text, callback data]
    if (
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      value[1].includes(':')
    ) {
      return [
        value[0],
        value[1]
          .split(':')
          .map((part) => (GENERATED_ID.test(part) ? '<id>' : part))
          .join(':'),
      ];
    }
    return value.map(normalizeCallbackIds);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeCallbackIds(item)])
    );
  }
  return value;
}
