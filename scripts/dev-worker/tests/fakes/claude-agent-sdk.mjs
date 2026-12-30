// .mjs, not TypeScript: loader.mjs resolves the SDK to it in the lane process under test (plain node, no TS loader).
/**
 * Fake @anthropic-ai/claude-agent-sdk of the integration tests: a scripted Claude session. `query({ prompt, options })`
 * reads the user messages from `prompt` and answers each with the steps of the next matching turn of
 * $INTEGRATION_ROOT/claude.json:
 *
 *   { "sessionId": "golden-session-1", "turns": [{ "match": "regex", "steps": [ … ] }], "contextUsage": { … } }
 *
 * Steps (in order): { "text" } an assistant text; { "tool", "input", "result", "isError" } a tool call that runs
 * without asking; { "ask", "input", "result" } a tool call through options.canUseTool (questions, permission prompts,
 * ExitPlanMode); { "mcp", "input" } a call of one of the process's own in-process MCP tools; { "system": {…} } and
 * { "message": {…} } raw stream messages (task events, rate limits); { "planLimit": { "resetsIn", "type", "endTurn" } }
 * a request the plan refused (Claude Code's synthetic message with the reset `resetsIn` seconds from now, then the
 * refused result: the turn's own, or at once with `endTurn`); { "endTurn": true } the turn's result (its last text) at
 * once, the later steps a turn Claude Code starts by itself; { "waitFor": "interrupt" } wait for query.interrupt();
 * { "waitFor": "<file>" } wait until the scenario writes that file of its directory; { "readNext": true } the turn reads
 * the next user message at this step (its answer covers both; a message no step reads gets a turn of its own);
 * { "result", "isError" } the turn's result (default: the last text). A message without a matching
 * turn gets the reply "golden ok". Every prompt, option set, permission decision and control call is recorded.
 *
 * setModel() refuses the ids of `unknownModels`, as Claude Code does.
 *
 * As Claude Code does (seen on 2.1.354), a result names the messages its turn read (`user_message_uuids`: the uuids the
 * consumer gave them); a turn Claude Code starts by itself names none.
 *
 * interrupt() acts as Claude Code's does on an open-input session: it ends the turn, and unless the session declared
 * `perTaskStopAffordance` (the consumer stops background tasks one by one; the SDK's typings name background agents
 * and workflows as spared) it also kills the running background tasks (the last `background_tasks_changed` set): each
 * gets a `task_notification` with status `stopped`, then an empty set.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './record.mjs';

const DEFAULT_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Task', 'AskUserQuestion'];
/** A longer prompt (a part of a large text for the analyst) is recorded by its start and its length. */
const PROMPT_RECORDED_MAX = 4000;
const PROMPT_RECORDED_START = 600;
/** How often a `waitFor` step looks for its file. */
const RELEASE_POLL_MS = 20;
const DEFAULT_CONTEXT = {
  percentage: 12.5,
  totalTokens: 25000,
  maxTokens: 200000,
  rawMaxTokens: 1000000,
  autoCompactThreshold: 900000,
  autocompactSource: 'flag',
  isAutoCompactEnabled: true,
};

/** The aliases and what they stand for (made-up versions: the fixtures do not follow Anthropic's releases). */
const ALIASES = ['haiku', 'sonnet', 'opus', 'fable'];
const resolvedModel = (model) => (ALIASES.includes(model) ? `claude-${model}-9-1` : model);

function script() {
  const file = join(process.env.INTEGRATION_ROOT ?? '/nonexistent', 'claude.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}

/** The text of a user message (string content or text blocks). */
function promptText(message) {
  const content = message?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
      .join('\n');
  }
  return '';
}

/** The options worth recording (functions and environments left out). */
function optionSummary(options = {}) {
  // The side projects' index at the end of the system prompt, when there is one
  const sideProjects = /\n## Side projects\n[\s\S]*$/.exec(options.systemPrompt?.append ?? '')?.[0];
  return {
    ...(sideProjects ? { sideProjects } : {}),
    model: options.model,
    effort: options.effort,
    permissionMode: options.permissionMode,
    resume: options.resume,
    settings: options.settings,
    tools: options.tools,
    allowedTools: options.allowedTools,
    mcpServers: Object.keys(options.mcpServers ?? {}),
    settingSources: options.settingSources,
    forwardSubagentText: options.forwardSubagentText,
  };
}

let toolUseCounter = 0;

/** The `result` message of a turn (an interrupted one carries what Claude Code's does). */
function resultMessage({ result, uuids = [], isError = false, interrupted = false }) {
  return {
    type: 'result',
    subtype: interrupted || isError ? 'error_during_execution' : 'success',
    is_error: interrupted || isError,
    result: interrupted ? '' : result,
    // What Claude Code's result of an interrupted turn carries (seen live after /stop, 2026-12-05)
    ...(interrupted
      ? { errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'] }
      : {}),
    duration_ms: 1000,
    duration_api_ms: 900,
    num_turns: 1,
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    ...(uuids.length ? { user_message_uuid: uuids.at(-1), user_message_uuids: [...uuids] } : {}),
  };
}

/** Claude Code's text of a plan limit (window by its rateLimitType), its reset cut down to the minute, in UTC. */
function limitText(type, resetsAt) {
  const window = { five_hour: '5-hour ', seven_day: 'weekly ' }[type] ?? '';
  const when = new Date(resetsAt * 1000)
    .toLocaleString('en-US', {
      timeZone: 'UTC',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      ...(resetsAt - Date.now() / 1000 > 86400 ? { month: 'short', day: 'numeric' } : {}),
    })
    .replace(/[ \u202f]([AP]M)/i, (_all, half) => half.toLowerCase());
  return `You've hit your ${window}limit · resets ${when} (UTC)`;
}

export function query({ prompt, options = {} }) {
  const plan = script();
  const sessionId = options.resume ?? plan.sessionId ?? 'golden-session-1';
  const used = new Set();
  const outbox = [];
  let wake = null;
  let interrupted = false;
  let interruptWaiter = null;
  let closed = false;
  let failure = null;
  let currentModel = options.model;
  record('claude-query', { options: optionSummary(options) });

  /** Background tasks running now (the last background_tasks_changed of the script). */
  let liveTasks = [];

  const push = (message) => {
    if (message.type === 'system' && message.subtype === 'background_tasks_changed')
      liveTasks = message.tasks ?? [];
    outbox.push({ session_id: sessionId, ...message });
    wake?.();
  };

  /** What an interrupt does to the background tasks: kept with the per-task stop declared, killed otherwise. */
  function interruptBackground() {
    if (options.perTaskStopAffordance || !liveTasks.length) return;
    for (const task of liveTasks) {
      push({
        type: 'system',
        subtype: 'task_notification',
        task_id: task.task_id,
        ...(task.run_id ? { run_id: task.run_id } : {}),
        status: 'stopped',
        summary: 'Stopped by the interrupt',
      });
    }
    push({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  }

  function nextTurn(text) {
    const turns = plan.turns ?? [];
    for (let i = 0; i < turns.length; i++) {
      if (used.has(i) && !turns[i].repeat) continue;
      if (turns[i].match && !new RegExp(turns[i].match, 's').test(text)) continue;
      used.add(i);
      return turns[i];
    }
    return { steps: [{ text: 'golden ok' }] };
  }

  /** The in-process MCP tool and the name Claude Code gives it (mcp__<server>__<tool>). */
  function mcpTool(name) {
    for (const [serverName, server] of Object.entries(options.mcpServers ?? {})) {
      const found = server?.instance?.tools?.find((t) => t.name === name);
      if (found) return { handler: found.handler, fullName: `mcp__${serverName}__${name}` };
    }
    throw new Error(`integration Claude: no MCP tool ${name}`);
  }

  function toolCall(name, input) {
    const id = `toolu_golden_${++toolUseCounter}`;
    push({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    });
    return id;
  }

  function toolResult(id, content, isError = false) {
    push({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }],
      },
    });
  }

  async function runTurn(text, uuid) {
    const turn = nextTurn(text);
    // The resets of this turn's plan limits count from its start (one limit, one reset, as Claude Code reports it)
    const startedAt = Math.floor(Date.now() / 1000);
    // The messages this turn read: its result names them
    let uuids = uuid ? [uuid] : [];
    let last = '';
    let result;
    let isError = false;
    interrupted = false;
    for (const step of turn.steps ?? []) {
      if (interrupted) break;
      if (step.text !== undefined) {
        last = step.text;
        push({
          type: 'assistant',
          parent_tool_use_id: null,
          message: { role: 'assistant', content: [{ type: 'text', text: step.text }] },
        });
      } else if (step.tool) {
        const id = toolCall(step.tool, step.input ?? {});
        toolResult(id, step.result ?? 'ok', Boolean(step.isError));
      } else if (step.ask) {
        const id = toolCall(step.ask, step.input ?? {});
        const controller = new AbortController();
        const decision = await options.canUseTool?.(step.ask, step.input ?? {}, {
          signal: controller.signal,
          suggestions: [],
          toolUseID: id,
        });
        record('claude-permission', { tool: step.ask, decision: decision ?? null });
        if (decision?.behavior === 'allow') {
          toolResult(id, step.result ?? JSON.stringify(decision.updatedInput ?? {}));
        } else {
          toolResult(id, decision?.message ?? 'denied', true);
        }
      } else if (step.mcp) {
        const found = mcpTool(step.mcp);
        const id = toolCall(found.fullName, step.input ?? {});
        const out = await found.handler(step.input ?? {}, {});
        const content = (out?.content ?? []).map((part) => part.text ?? '').join('\n');
        record('claude-mcp', { tool: step.mcp, result: content.slice(0, 2000) });
        toolResult(id, content, Boolean(out?.isError));
      } else if (step.system) {
        push({ type: 'system', ...step.system });
      } else if (step.message) {
        push(step.message);
      } else if (step.planLimit) {
        // A request the plan refused, as Claude Code reports it (SDK 0.3.332): its synthetic message with the exact
        // reset, then the turn's result with the same text; `endTurn` pushes that result at once (more steps may follow,
        // e.g. a turn Claude Code starts by itself for a background task's notification), else it is the turn's own
        const { resetsIn = 3600, type = 'five_hour', endTurn = false } = step.planLimit;
        const resetsAt = startedAt + resetsIn;
        const text = limitText(type, resetsAt);
        push({
          type: 'assistant',
          parent_tool_use_id: null,
          message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
          error: 'rate_limit',
          is_api_error_message: true,
          api_error: 'usage_limit_reached',
          api_error_params: {
            rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: type },
          },
        });
        if (endTurn) {
          push(resultMessage({ result: text, uuids, isError: true }));
          uuids = [];
        } else {
          result = text;
          isError = true;
        }
      } else if (step.endTurn) {
        // The turn ends here with its answer so far; the steps after it are a turn Claude Code starts by itself (e.g. for
        // a background task's notification while the worker is idle)
        push(resultMessage({ result: last, uuids }));
        last = '';
        uuids = [];
      } else if (step.throw) {
        // The Claude Code process failed: the stream ends with this error
        throw new Error(step.throw);
      } else if (step.waitFor === 'interrupt') {
        if (!interrupted) await new Promise((resolve) => (interruptWaiter = resolve));
      } else if (step.waitFor) {
        const file = join(process.env.INTEGRATION_ROOT ?? '/nonexistent', step.waitFor);
        while (!existsSync(file))
          await new Promise((resolve) => setTimeout(resolve, RELEASE_POLL_MS));
      } else if (step.readNext) {
        const { value: folded } = await prompt.next();
        if (folded) record('claude-prompt', { text: promptText(folded) });
        if (folded?.uuid) uuids.push(folded.uuid);
      } else if (step.result !== undefined) {
        result = step.result;
        isError = Boolean(step.isError);
      }
    }
    push(resultMessage({ result: result ?? last, uuids, isError, interrupted }));
  }

  // Read the prompt stream in the background: each user message runs one turn, in order
  const reader = (async () => {
    let started = false;
    // A one-shot session (a string prompt, e.g. the fast lane's web research) is one user message
    const messages =
      typeof prompt === 'string'
        ? [{ type: 'user', message: { role: 'user', content: prompt } }]
        : prompt;
    for await (const message of messages) {
      if (closed) break;
      const text = promptText(message);
      const more = text.length - PROMPT_RECORDED_MAX;
      record('claude-prompt', {
        text:
          more > 0
            ? `${text.slice(0, PROMPT_RECORDED_START)}… (${text.length} characters in all)`
            : text,
      });
      if (!started) {
        started = true;
        push({
          type: 'system',
          subtype: 'init',
          model: options.model,
          permissionMode: options.permissionMode,
          tools: [...(options.tools ?? DEFAULT_TOOLS), ...(options.allowedTools ?? [])],
          mcp_servers: Object.keys(options.mcpServers ?? {}).map((name) => ({
            name,
            status: 'connected',
          })),
          slash_commands: ['compact', 'context'],
          cwd: options.cwd,
        });
      }
      await runTurn(text, message.uuid);
    }
    closed = true;
    wake?.();
  })().catch((error) => {
    record('claude-error', { message: String(error?.message ?? error) });
    failure = error;
    closed = true;
    wake?.();
  });

  const iterator = (async function* () {
    for (;;) {
      if (outbox.length) {
        yield outbox.shift();
        continue;
      }
      if (closed) break;
      await new Promise((resolve) => (wake = resolve));
      wake = null;
    }
    await reader;
    if (failure) throw failure;
  })();

  return Object.assign(iterator, {
    async interrupt() {
      record('claude-control', { call: 'interrupt' });
      interruptBackground();
      interrupted = true;
      interruptWaiter?.();
      interruptWaiter = null;
    },
    async setModel(model) {
      record('claude-control', { call: 'setModel', model });
      // As Claude Code does with an id the API does not know
      if (plan.unknownModels?.includes(model)) throw new Error(`Model '${model}' not found`);
      currentModel = model;
    },
    async setPermissionMode(mode) {
      record('claude-control', { call: 'setPermissionMode', mode });
    },
    async applyFlagSettings(settings) {
      record('claude-control', { call: 'applyFlagSettings', settings });
    },
    async stopTask(taskId) {
      record('claude-control', { call: 'stopTask', taskId });
    },
    async getContextUsage() {
      return {
        ...DEFAULT_CONTEXT,
        ...(plan.namesModel ? { model: resolvedModel(currentModel) } : {}),
        ...(plan.contextUsage ?? {}),
      };
    },
    async supportedModels() {
      return ALIASES.map((value) => ({
        value,
        resolvedModel: resolvedModel(value),
        displayName: value,
        description: '',
      }));
    },
    async supportedCommands() {
      return [];
    },
    // The SDK's /usage data (plan windows before the first rate_limit_event): none in the scripted session
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      return plan.usage ?? {};
    },
    close() {
      record('claude-control', { call: 'close' });
      closed = true;
      interruptWaiter?.();
      wake?.();
    },
  });
}

/** In-process MCP tools: kept as given, so scripted steps can call their handlers. */
export function tool(name, description, inputSchema, handler) {
  return { name, description, inputSchema, handler };
}

export function createSdkMcpServer({ name, version, tools = [] }) {
  return { type: 'sdk', name, instance: { name, version, tools } };
}

/** Subagent transcripts (/agents): from $INTEGRATION_ROOT/subagents.json ({ "<agent id>": [messages] }). */
export async function getSubagentMessages(_sessionId, agentId) {
  const file = join(process.env.INTEGRATION_ROOT ?? '/nonexistent', 'subagents.json');
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return all[agentId] ?? [];
}
