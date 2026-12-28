/**
 * Contract smoke test of the Claude Agent SDK against the surfaces the dev worker relies on (src/lanes/worker/), with the
 * real Claude and the cheapest model: run by the weekly Claude Code update job (.github/workflows/claude-code-update.yml)
 * on a candidate SDK version. Needs CLAUDE_CODE_OAUTH_TOKEN. Prints one line per check and exits 1 when one fails.
 * It calls the SDK directly (not clients/ClaudeSdk): the SDK's own surface is what it checks.
 *
 * Checked: system/init with a session id; canUseTool allow (a Write is asked for and runs) and deny (nothing is
 * written, the session goes on);
 * AskUserQuestion answered through updatedInput.answers; setPermissionMode reflected in a `status` message;
 * supportedModels() and setModel(); a background shell task in `background_tasks_changed`; a `rate_limit_event`
 * (soft: the plan may not send one); resume of the session from its transcript with CLAUDE_CODE_TRANSCRIPT_LOCAL_GC;
 * what the worker's /agents uses: a subagent's text, tool calls and their results streamed with agent_id
 * (forwardSubagentText), getSubagentMessages() with the results and (soft: not in the SDK's type) the entries' times,
 * the end of a foreground subagent with the Agent tool's result, and `async_launched` for a background one;
 * the auto-compact window (/autocompact): given at session start (`options.settings.autoCompactWindow`) it is the one
 * getContextUsage reports (hard), also after a resume (hard), and a live `applyFlagSettings({ autoCompactWindow })`
 * changes it and `null` returns to the default (soft: not on Claude Code 2.1.332, so the weekly update shows when it
 * starts to work).
 *
 * Usage: npm --prefix scripts/dev-worker run build && node scripts/dev-worker/dist/cli/sdk-smoke.js
 * Env: CLAUDE_CODE_OAUTH_TOKEN, SMOKE_MODEL (default haiku).
 */
import {
  getSubagentMessages,
  query,
  type CanUseTool,
  type Options,
  type Query,
  type SDKControlGetContextUsageResponse,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MODEL = process.env.SMOKE_MODEL || 'haiku';
const TURN_TIMEOUT_MS = 120_000;
/** Time for the status messages of a permission mode switch to arrive. */
const STATUS_SETTLE_MS = 1000;
/** Time for the first session's Claude Code process to end before the resume. */
const CLOSE_SETTLE_MS = 2000;
/** How much of a result, an error or the streamed subagent text goes into a check line. */
const RESULT_SHOWN = 200;
const ERROR_SHOWN = 300;
const STREAMED_SHOWN = 120;
const MAX_TURNS = 8;
/** The auto-compact windows set at session start and live (both differ from the default). */
const START_WINDOW = 150_000;
const LIVE_WINDOW = 120_000;

/** The fields of the stream messages the checks read (the SDK's union types do not all carry them). */
interface StreamFields {
  type: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  permissionMode?: string;
  tasks?: unknown[];
  agent_id?: string;
  parent_tool_use_id?: string | null;
  task_id?: string;
  task_type?: string;
  subagent_type?: string;
  tool_use_id?: string;
  tool_use_result?: { status?: string };
  message?: { content?: unknown };
}

interface ContentItem {
  type: string;
  text?: string;
  id?: string;
  tool_use_id?: string;
}

/** A turn's `result` message (or the error that ended the stream). */
interface TurnResult {
  is_error?: boolean;
  subtype?: string;
  errors?: string[];
  result?: unknown;
  session_id?: string;
}

/** getContextUsage's answer with the auto-compact source Claude Code reports (not in the SDK's type). */
type ContextUsage = SDKControlGetContextUsageResponse & { autocompactSource?: string };

interface CheckResult {
  name: string;
  ok: boolean;
  soft: boolean;
}

/** What a session's stream showed so far. */
interface Seen {
  init: StreamFields | null;
  statusModes: string[];
  backgroundTasks: number;
  rateLimit: boolean;
  taskStarts: StreamFields[];
  subagentTexts: { agentId: string; text: string }[];
  /** Tool calls and results of subagents: `<agent id> <tool_use id>`. */
  subagentCalls: string[];
  subagentResults: string[];
  toolResults: string[];
  resultStatuses: Map<string | undefined, string | undefined>;
}

interface Session {
  q: Query;
  seen: Seen;
  send: (text: string) => Promise<TurnResult>;
}

/** A turn's outcome for the log: its text, or its error subtype and errors. */
const describe = (result: TurnResult | undefined): string =>
  `${result?.is_error ? `error ${result.subtype ?? ''} ${(result.errors ?? []).join('; ')} ` : ''}${String(result?.result ?? '')}`
    .trim()
    .slice(0, RESULT_SHOWN);
const errorText = (error: unknown): string =>
  String((error as Error)?.message ?? error).slice(0, ERROR_SHOWN);
const contextUsage = async (q: Query): Promise<ContextUsage> =>
  (await q.getContextUsage({ detail: 'summary' })) as ContextUsage;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const results: CheckResult[] = [];
const check = (name: string, ok: unknown, detail = '', soft = false): void => {
  results.push({ name, ok: Boolean(ok), soft });
  console.log(`${ok ? 'ok  ' : soft ? 'warn' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const cwd = mkdtempSync(join(tmpdir(), 'sdk-smoke-'));
writeFileSync(join(cwd, 'README.md'), 'sdk smoke test\n');
const env: Record<string, string | undefined> = {
  ...process.env,
  CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '1',
};
delete env.TELEGRAM_BOT_TOKEN;
delete env.TELEGRAM_CHAT_ID;

/** Record one stream message in `seen`. */
function observe(seen: Seen, raw: SDKMessage): void {
  const message = raw as unknown as StreamFields;
  if (message.type === 'system' && message.subtype === 'init') seen.init = message;
  if (message.type === 'system' && message.subtype === 'status' && message.permissionMode)
    seen.statusModes.push(message.permissionMode);
  if (message.type === 'system' && message.subtype === 'background_tasks_changed')
    seen.backgroundTasks = Math.max(seen.backgroundTasks, (message.tasks ?? []).length);
  if (message.type === 'rate_limit_event') seen.rateLimit = true;
  if (message.type === 'system' && message.subtype === 'task_started')
    seen.taskStarts.push(message);
  const content = (
    Array.isArray(message.message?.content) ? message.message.content : []
  ) as ContentItem[];
  if (message.type === 'assistant' && message.agent_id)
    for (const item of content)
      if (item.type === 'text')
        seen.subagentTexts.push({ agentId: message.agent_id, text: String(item.text) });
      else if (item.type === 'tool_use') seen.subagentCalls.push(`${message.agent_id} ${item.id}`);
  if (message.type === 'user' && message.agent_id)
    for (const item of content)
      if (item.type === 'tool_result')
        seen.subagentResults.push(`${message.agent_id} ${item.tool_use_id}`);
  if (message.type === 'user' && !message.parent_tool_use_id)
    for (const item of content)
      if (item.type === 'tool_result') {
        seen.toolResults.push(String(item.tool_use_id));
        seen.resultStatuses.set(item.tool_use_id, message.tool_use_result?.status);
      }
}

/** A streaming session driven turn by turn: send() resolves with the turn's `result` message. */
function session(options: Options): Session {
  const queue: SDKUserMessage[] = [];
  const waiting: { wake?: () => void } = {};
  async function* input(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (queue.length) yield queue.shift() as SDKUserMessage;
      await new Promise<void>((resolve) => (waiting.wake = resolve));
    }
  }
  const q = query({ prompt: input(), options });
  const seen: Seen = {
    init: null,
    statusModes: [],
    backgroundTasks: 0,
    rateLimit: false,
    taskStarts: [],
    subagentTexts: [],
    subagentCalls: [],
    subagentResults: [],
    toolResults: [],
    resultStatuses: new Map(),
  };
  const pending: { result?: (message: TurnResult) => void } = {};
  (async () => {
    for await (const message of q) {
      observe(seen, message);
      if (message.type === 'result') pending.result?.(message as unknown as TurnResult);
    }
  })().catch((error: unknown) => pending.result?.({ is_error: true, result: String(error) }));
  const send = (text: string) =>
    new Promise<TurnResult>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`turn timed out: ${text}`)), TURN_TIMEOUT_MS);
      pending.result = (message) => {
        clearTimeout(timer);
        resolve(message);
      };
      queue.push({
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
      } as SDKUserMessage);
      waiting.wake?.();
    });
  return { q, seen, send };
}

const decisions = { askedQuestion: false, allowed: false, denied: false };
const canUseTool: CanUseTool = async (toolName, input) => {
  if (toolName === 'AskUserQuestion') {
    decisions.askedQuestion = true;
    const questions = (input.questions ?? []) as { question: string }[];
    const answers = Object.fromEntries(questions.map((q) => [q.question, 'blue']));
    return { behavior: 'allow', updatedInput: { ...input, answers } };
  }
  // Write needs a permission in the default mode (a harmless Bash command like `echo` may run without one)
  if (toolName === 'Write' && String(input.file_path ?? '').includes('forbidden-smoke')) {
    decisions.denied = true;
    return { behavior: 'deny', message: 'Denied by the smoke test.' };
  }
  if (toolName === 'Write') decisions.allowed = true;
  return { behavior: 'allow', updatedInput: input };
};

const options: Options = {
  model: MODEL,
  cwd,
  env,
  permissionMode: 'default',
  canUseTool,
  settingSources: [],
  forwardSubagentText: true,
  maxTurns: MAX_TURNS,
};
const isSubagentStart = (task: StreamFields) =>
  task.task_type === 'local_agent' || Boolean(task.subagent_type);

let sessionId: string | undefined;
try {
  const s = session(options);
  const first = await s.send(
    'Use the Write tool to create the file allowed-smoke.txt containing exactly smoke-ok, then reply with: written'
  );
  sessionId = s.seen.init?.session_id ?? first.session_id;
  check('system/init with a session id', s.seen.init?.session_id, s.seen.init?.model);
  check(
    'canUseTool allow: Write asked and ran',
    decisions.allowed && existsSync(join(cwd, 'allowed-smoke.txt')),
    describe(first)
  );

  const denied = await s.send(
    'Use the Write tool to create forbidden-smoke.txt containing x. If it is denied, reply with exactly: denied-ok'
  );
  check(
    'canUseTool deny: not written, the session goes on',
    decisions.denied && !existsSync(join(cwd, 'forbidden-smoke.txt')) && !denied.is_error,
    describe(denied)
  );

  const asked = await s.send(
    'Use the AskUserQuestion tool once: question "Which color?", header "Color", options "red" and "blue". ' +
      'Then reply with the chosen color only.'
  );
  check(
    'AskUserQuestion answered via updatedInput.answers',
    decisions.askedQuestion && /blue/i.test(String(asked.result ?? '')),
    describe(asked)
  );

  await s.q.setPermissionMode('plan');
  await s.q.setPermissionMode('default');
  await wait(STATUS_SETTLE_MS);
  check(
    'setPermissionMode reflected in status messages',
    s.seen.statusModes.includes('plan'),
    s.seen.statusModes.join(','),
    true
  );

  const models = await s.q.supportedModels();
  check(
    'supportedModels()',
    Array.isArray(models) && models.length > 0,
    models.map((m) => m.value).join(',')
  );
  await s.q.setModel(MODEL);
  check('setModel()', true);

  // Resume: the first session ends cleanly, a new Claude Code process continues it from its transcript
  s.q.close();
  await wait(CLOSE_SETTLE_MS);
  const r = session({ ...options, resume: sessionId });
  const resumed = await r.send(
    'What text did you write into allowed-smoke.txt? Reply with that text only.'
  );
  check(
    'resume from the transcript',
    /smoke-ok/.test(String(resumed.result ?? '')),
    describe(resumed)
  );

  await r.send(
    'Use the Bash tool with run_in_background set to true to run `sleep 20`, then reply with exactly: started'
  );
  check(
    'background task in background_tasks_changed',
    r.seen.backgroundTasks > 0,
    `max ${r.seen.backgroundTasks}`
  );
  check('rate_limit_event', s.seen.rateLimit || r.seen.rateLimit, '', true);

  // /agents of the worker: a subagent's text streams in with agent_id = its task id (forwardSubagentText), its
  // earlier messages come from getSubagentMessages(), and a foreground one ends with the Agent tool's result
  const sub = await r.send(
    'Use the Agent tool once, in the foreground (not in the background), with a general-purpose subagent and the ' +
      'prompt "Run `echo sub-out` with Bash, then reply with exactly: sub-ok". Then reply with exactly what it answered.'
  );
  const started = r.seen.taskStarts.find(isSubagentStart);
  check(
    'subagent task_started (task id, tool_use id)',
    started?.task_id && started?.tool_use_id,
    describe(sub)
  );
  const streamed = r.seen.subagentTexts.filter((m) => m.agentId === started?.task_id);
  check(
    'subagent text streamed with agent_id (forwardSubagentText)',
    streamed.some((m) => /sub-ok/.test(m.text)),
    streamed
      .map((m) => m.text)
      .join(' | ')
      .slice(0, STREAMED_SHOWN)
  );
  const calls = r.seen.subagentCalls.filter((call) => call.startsWith(`${started?.task_id} `));
  check(
    'subagent tool results streamed with agent_id, one per call',
    calls.length > 0 && calls.every((call) => r.seen.subagentResults.includes(call)),
    `${calls.length} call(s), ${r.seen.subagentResults.length} result(s)`
  );
  const history = started?.task_id
    ? await getSubagentMessages(r.seen.init?.session_id ?? sessionId ?? '', started.task_id).catch(
        (error: unknown) => {
          // The check below reports the empty history as the failure
          console.error(`getSubagentMessages: ${errorText(error)}`);
          return [];
        }
      )
    : [];
  check(
    'getSubagentMessages() returns its messages',
    ['sub-ok', 'tool_result', 'sub-out'].every((part) =>
      JSON.stringify(history.map((m) => m.message)).includes(part)
    ),
    `${history.length} message(s)`
  );
  check(
    'getSubagentMessages() entries carry a timestamp',
    history.length > 0 && history.every((m) => 'timestamp' in m && Boolean(m.timestamp)),
    '',
    true
  );
  check(
    'foreground subagent ends with the Agent tool result',
    r.seen.toolResults.includes(String(started?.tool_use_id)),
    ''
  );
  // A background subagent: its Agent call returns at once with status async_launched (the worker must not take
  // that result as the end of the subagent)
  const before = r.seen.taskStarts.length;
  await r.send(
    'Use the Agent tool once with run_in_background set to true, a general-purpose subagent and the prompt ' +
      '"Run sleep 5 with Bash, then reply with exactly: bg-ok". Do not wait for it; reply with exactly: launched'
  );
  const bg = r.seen.taskStarts.slice(before).find(isSubagentStart);
  check(
    'background subagent: Agent tool result has status async_launched',
    bg && r.seen.resultStatuses.get(bg.tool_use_id) === 'async_launched',
    String(r.seen.resultStatuses.get(bg?.tool_use_id))
  );
  await r.q.interrupt().catch((error: unknown) => {
    // Best effort: the session is closed right after
    console.error(`interrupt: ${errorText(error)}`);
  });
  r.q.close();
} catch (error) {
  check('session ran to the end', false, errorText(error));
}

// The auto-compact window (the worker starts with 1M, the owner's /autocompact changes it): short sessions of their own
let compactSessionId: string | null = null;
let a: Session | null = null;
try {
  a = session({ ...options, settings: { autoCompactWindow: START_WINDOW }, maxTurns: 1 });
  await a.send('Reply with exactly: ok');
  compactSessionId = a.seen.init?.session_id ?? null;
  const started = await contextUsage(a.q);
  check(
    'auto-compact window from options.settings at session start',
    started?.rawMaxTokens === START_WINDOW && started?.autocompactSource === 'settings',
    `rawMaxTokens ${started?.rawMaxTokens}, source ${started?.autocompactSource}, threshold ${started?.autoCompactThreshold}`
  );
  await a.q.applyFlagSettings({ autoCompactWindow: LIVE_WINDOW });
  const live = await contextUsage(a.q);
  check(
    'auto-compact window changed live by applyFlagSettings',
    live?.rawMaxTokens === LIVE_WINDOW,
    `rawMaxTokens ${live?.rawMaxTokens} (a new window applies from the next session until this passes)`,
    true
  );
  await a.q.applyFlagSettings({ autoCompactWindow: null });
  const reverted = await contextUsage(a.q);
  check(
    'auto-compact window back to the default with null',
    reverted?.autocompactSource !== 'settings' &&
      ![LIVE_WINDOW, START_WINDOW].includes(reverted?.rawMaxTokens),
    `rawMaxTokens ${reverted?.rawMaxTokens}, source ${reverted?.autocompactSource}`,
    true
  );
} catch (error) {
  check('auto-compact window session ran', false, errorText(error));
} finally {
  a?.q.close();
}
// The worker resumes its session at every start: the window given then holds for the resumed session
let b: Session | null = null;
try {
  if (!compactSessionId) throw new Error('no session id to resume');
  b = session({
    ...options,
    resume: compactSessionId,
    settings: { autoCompactWindow: START_WINDOW },
    maxTurns: 1,
  });
  await b.send('Reply with exactly: ok');
  const resumed = await contextUsage(b.q);
  check(
    'auto-compact window from options.settings after a resume',
    resumed?.rawMaxTokens === START_WINDOW && resumed?.autocompactSource === 'settings',
    `rawMaxTokens ${resumed?.rawMaxTokens}, source ${resumed?.autocompactSource}`
  );
} catch (error) {
  check('auto-compact window after a resume', false, errorText(error));
} finally {
  b?.q.close();
}

const failed = results.filter((result) => !result.ok && !result.soft);
console.log(failed.length ? `${failed.length} check(s) failed` : 'all checks passed');
process.exit(failed.length ? 1 : 0);
