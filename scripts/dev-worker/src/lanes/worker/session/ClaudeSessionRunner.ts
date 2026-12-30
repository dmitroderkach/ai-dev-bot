import { readFileSync } from 'node:fs';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { inject, injectable } from '../../../di/decorators';
import { ClaudeSdk } from '../../../clients/ClaudeSdk';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { FailureReporter } from '../../../core/FailureReporter';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { SDK_MODES, WORKER } from '../../../constants/worker';
import { AnthropicTokenProxy } from '../../../services/AnthropicTokenProxy';
import { Chat } from '../../../services/chat/Chat';
import { Interactions } from '../../../services/chat/Interactions';
import { ClaudeTokenIdentity } from '../../../services/limits/ClaudeTokenIdentity';
import { VoiceTriggers } from '../../../services/voice/VoiceTriggers';
import { claudeEnv, claudeUser, spawnClaudeCode } from '../../../utils/Isolation';
import { packageFile } from '../../../utils/PackageFile';
import { renderPrompt, withChatLanguage } from '../../../utils/Project';
import { Translator } from '../../../i18n/Translator';
import { syntheticLimitInfo } from '../../../utils/claude/ClaudeLimits';
import { classifierDenial, notificationText } from '../../../utils/claude/ClaudeMessages';
import { autoCompactOptions } from '../../../utils/Settings';
import { AgentsView } from '../background/AgentsView';
import { BackgroundTasks, type SdkTask } from '../background/BackgroundTasks';
import { ClaudeInput } from './ClaudeInput';
import { RateLimits } from '../turns/RateLimits';
import { SavedPlans } from '../chat/SavedPlans';
import { SideProjects } from './SideProjects';
import { ToolPermissions, type ToolOptions } from '../turns/ToolPermissions';
import { TurnTracker, type TurnResult } from '../turns/TurnTracker';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerPaths } from './WorkerPaths';
import { WorkerSettings } from '../settings/WorkerSettings';
import { WorkerState } from './WorkerState';
import { SimulatedLimitState } from '../../../services/limits/SimulatedLimitState';
import { LIMIT_SIMULATION } from '../../../constants/limits';
import { describeTool } from '../../../utils/claude/ToolText';
import { errorText, type ContentItem } from '../turns/WorkerText';
import { ownerReason } from '../../../utils/OwnerErrorText';

/** The parts of the Agent SDK's stream messages the worker reads (the SDK's own union is far wider). */
interface WorkerStreamMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  agent_id?: string;
  parent_tool_use_id?: string | null;
  permissionMode?: string;
  model?: string;
  task_id?: string;
  tasks?: SdkTask[];
  message?: { content?: ContentItem[] | string };
  tool_use_result?: { status?: string };
  rate_limit_info?: Record<string, unknown>;
  [key: string]: unknown;
}

const SYSTEM_PROMPT_FILE = 'system-prompt.md';

/**
 * The worker's ONE Claude Code session for the whole run (Claude Agent SDK, streaming input), like an interactive
 * terminal: started (resumed from the saved session) at start, its stream turned into turns, tool steps, mode
 * changes, plan limits, background tasks and subagents; resumed after an unexpected end (at most a few times).
 * Claude Code runs as Claude's user without the worker's secrets, with the token proxy's placeholder.
 */
@injectable()
export class ClaudeSessionRunner {
  private readonly logger: Logger;
  private readonly systemPrompt: string;
  private readonly env: NodeJS.ProcessEnv = process.env;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(ClaudeSdk) private readonly sdk: ClaudeSdk,
    @inject(ClaudeInput) private readonly input: ClaudeInput,
    @inject(VoiceTriggers) private readonly triggers: VoiceTriggers,
    @inject(AnthropicTokenProxy) private readonly proxy: AnthropicTokenProxy,
    @inject(ClaudeTokenIdentity) private readonly tokenIdentity: ClaudeTokenIdentity,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(ToolPermissions) private readonly permissions: ToolPermissions,
    @inject(TurnTracker) private readonly turns: TurnTracker,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(AgentsView) private readonly agents: AgentsView,
    @inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @inject(SavedPlans) private readonly plans: SavedPlans,
    @inject(SideProjects) private readonly projects: SideProjects,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(Chat) private readonly chat: Chat,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(Config) private readonly config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(SimulatedLimitState) private readonly simulatedLimit: SimulatedLimitState,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ClaudeSession');
    this.systemPrompt = renderPrompt(readFileSync(packageFile(SYSTEM_PROMPT_FILE), 'utf8'));
  }

  /** Start the token proxy: the subscription token stays in the worker (ANTHROPIC_PROXY=off passes it as before). */
  public async startProxy(): Promise<void> {
    const token = this.config.string('CLAUDE_CODE_OAUTH_TOKEN');
    // The plan limits this run sees and the continuation record it writes belong to this token
    this.tokenIdentity.set(token);
    if (!token || this.config.string('ANTHROPIC_PROXY') === 'off') return;
    this.proxy.onError = (line) => this.logger.warn(line);
    await this.proxy.start(token);
    this.logger.info(`claude token proxy on ${this.proxy.url}`);
    // The template's own stack: a simulated plan limit (/simlimit) that still lasts applies to this run (else no read)
    if (this.simulatedLimit.enabled)
      await this.bestEffort.run(
        { reason: 'simulated limit', service: 'S3', operation: 'getObject' },
        () => this.simulatedLimit.load(LIMIT_SIMULATION.WORKER_KEY)
      );
  }

  /** How Claude Code runs here: the working copy, its environment and its user. */
  public claudeProcess(): Options {
    // Without the worker's secrets (bot, Google, GitHub App key); Claude never needs the Telegram bot
    const env: Record<string, string> = claudeEnv(this.env, { claude: true });
    // Claude Code trims its transcript file after a compaction instead of letting it grow for good
    env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC = '1';
    // The placeholder instead of the subscription token: requests go through the worker's proxy
    if (this.proxy.started) {
      env.ANTHROPIC_BASE_URL = this.proxy.url;
      env.CLAUDE_CODE_OAUTH_TOKEN = this.proxy.placeholder;
    }
    return {
      cwd: this.paths.repoDir,
      env,
      // Claude Code as Claude's user without the worker's secrets; the SDK's own spawn otherwise
      ...(claudeUser() ? { spawnClaudeCodeProcess: spawnClaudeCode } : {}),
    } as Options;
  }

  /** Run the Claude session until it ends; resumes `resumeId` when given. */
  private async runSession(resumeId: string | null): Promise<void> {
    const { state } = this;
    const session = this.sdk.query({
      prompt: this.input.messages(),
      options: {
        model: state.meta?.model ?? this.settings.workerModel,
        ...(state.meta?.effort ? { effort: state.meta.effort } : {}),
        // The auto-compact window (/autocompact, 1M by default): Claude Code takes it at session start
        ...autoCompactOptions(this.settings.workerAutoCompact()),
        ...this.claudeProcess(),
        ...(resumeId ? { resume: resumeId } : {}),
        // Every mode answers permission prompts through canUseTool: questions and plans reach the chat
        permissionMode: SDK_MODES[this.settings.currentMode()],
        canUseTool: (toolName: string, toolInput: Record<string, unknown>, options: ToolOptions) =>
          this.permissions.canUseTool(toolName, toolInput, options),
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: `${withChatLanguage(this.systemPrompt, this.i18n.current)}${this.plans.promptNote()}${this.projects.promptNote()}`,
          // Never recorded: by default a resumed session keeps the prompt and the tools it started with (until a
          // compaction), whatever a new image, the chat language or the saved plans changed in them. Within a session
          // the prompt stays the same, so its cache holds
          snapshot: false,
        },
        // user: the English-only hook (~/.claude/settings.json); project: CLAUDE.md and the repository settings
        settingSources: ['user', 'project', 'local'],
        // Subagents' text comes through the stream too (agent_id = their task id): /agents shows it from there
        forwardSubagentText: true,
        // /background stops a task by itself (stopTask): /stop then interrupts only the turn, and background subagents
        // and workflows keep running (without the declaration Claude Code's interrupt kills them all)
        perTaskStopAffordance: true,
        stderr: (data: string) =>
          this.logger.info(`claude: ${String(data).trim().slice(0, WORKER.STDERR_MAX)}`),
      } as never,
    });
    state.session = session;
    for await (const raw of session) {
      // One boundary per message: a failure (e.g. Telegram refused the answer) is reported, the session goes on
      try {
        await this.onMessage(raw as unknown as WorkerStreamMessage);
      } catch (error) {
        await this.failures.critical({
          what: 'failure.sessionMessage',
          service: 'Worker',
          operation: 'sessionMessage',
          error,
        });
      }
    }
  }

  /** One message of the session's stream. */
  private async onMessage(message: WorkerStreamMessage): Promise<void> {
    const { state } = this;
    state.lastActivity = Date.now();
    if (message.session_id && message.session_id !== state.meta?.sessionId) {
      state.patchMeta({ sessionId: message.session_id });
    }
    // A subagent's message (forwardSubagentText): its texts and tool calls, or their results; for /agents only, never a
    // step of the main turn
    if (
      (message.type === 'assistant' || message.type === 'user') &&
      (message.agent_id || message.parent_tool_use_id)
    ) {
      this.agents.onSubagentMessage(message);
      return;
    }
    // Claude Code's refusal of a request by the plan limit (a synthetic message with the exact reset): no step of a
    // turn, and no "⏳ Working…" for a turn Claude Code starts by itself (a background task's notification) only to be
    // refused; the turn's result says the rest
    const refusal = syntheticLimitInfo(message);
    if (refusal) {
      this.limits.onRateLimit(refusal);
      return;
    }
    if (message.type === 'assistant') {
      this.turns.ensureTurn();
      const content = Array.isArray(message.message?.content) ? message.message.content : [];
      for (const item of content) {
        if (item.type !== 'tool_use' || !item.id) continue;
        state.foregroundToolIds.add(item.id);
        state.toolCalls.set(item.id, { name: item.name ?? '', input: item.input ?? {} });
        if (state.toolCalls.size > WORKER.TOOL_CALLS_KEPT)
          state.toolCalls.delete(state.toolCalls.keys().next().value as string);
        // Claude switching to plan mode itself: Claude Code may allow EnterPlanMode without asking canUseTool
        if (item.name === 'EnterPlanMode' && !state.modeAfterTool.has(item.id)) {
          state.modeAfterTool.set(item.id, 'plan');
        }
        if (item.name === 'EnterPlanMode') state.selfModeTools.add(item.id);
        this.turns.onToolUse(describeTool(item.name ?? '', item.input), {
          id: item.id,
          name: item.name ?? '',
          input: item.input ?? {},
        });
      }
    } else if (message.type === 'user' && Array.isArray(message.message?.content)) {
      for (const item of message.message.content) {
        if (item.type !== 'tool_result' || !item.tool_use_id) continue;
        await this.onToolResult(item, message);
      }
    } else if (
      message.type === 'system' &&
      message.subtype === 'status' &&
      message.permissionMode
    ) {
      await this.settings.syncSdkMode(message.permissionMode);
    } else if (message.type === 'rate_limit_event') {
      this.limits.onRateLimit(message.rate_limit_info);
    } else if (
      message.type === 'system' &&
      (message.subtype === 'task_started' || message.subtype === 'task_notification')
    ) {
      if (message.subtype === 'task_started')
        state.taskStarts.set(String(message.task_id), message);
      else state.turnNotifications.push(notificationText(message, state.taskStarts));
      this.agents.onTaskEvent(message);
    } else if (message.type === 'system' && message.subtype === 'init') {
      state.sessionModel = message.model ?? state.sessionModel;
    } else if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
      this.background.onTasksChanged(message.tasks ?? []);
      this.agents.onLiveTasks(message.tasks ?? []);
    } else if (message.type === 'result') {
      await this.turns.finishTurn(message as TurnResult);
    }
  }

  /** A tool result: the call is done; an auto-mode refusal is shown; a plan-mode tool sets the owner's mode. */
  private async onToolResult(item: ContentItem, message: WorkerStreamMessage): Promise<void> {
    const { state } = this;
    const toolUseId = item.tool_use_id as string;
    state.foregroundToolIds.delete(toolUseId);
    this.turns.onToolResult(toolUseId, item.content, Boolean(item.is_error));
    // The auto mode classifier refused the call: Claude only gets an error, so the owner sees it here
    const denial = item.is_error ? classifierDenial(item.content) : undefined;
    if (denial) {
      const call = state.toolCalls.get(toolUseId);
      await this.chat.say(
        this.i18n.t('worker.classifierBlocked', {
          call: call ? `: ${describeTool(call.name, call.input)}` : '',
          reason: denial.reason
            ? this.i18n.t('worker.classifierReason', { reason: denial.reason })
            : '',
        }),
        { silent: true }
      );
    }
    // A background subagent's Agent call returns at once (`async_launched`): it runs on, so it has not ended
    const launched = ['async_launched', 'remote_launched'].includes(
      message.tool_use_result?.status ?? ''
    );
    if (!launched) this.agents.onAgentToolResult(toolUseId);
    // Leaving / entering plan mode: the mode the owner chose (Claude Code restores its own otherwise)
    const mode = state.modeAfterTool.get(toolUseId);
    const self = state.selfModeTools.delete(toolUseId);
    if (mode) {
      state.modeAfterTool.delete(toolUseId);
      if (!item.is_error && self)
        await this.settings.setMode(mode, { quiet: true, apply: false, announce: 'self' });
      else if (!item.is_error) await this.settings.setMode(mode, { quiet: mode !== 'plan' });
    }
  }

  /** Keep the session running for the whole worker run: resume it after an unexpected end. */
  public async keepSession(): Promise<void> {
    const { state } = this;
    let restarts = 0;
    let resumeId = state.meta?.sessionId ?? null;
    for (;;) {
      try {
        await this.runSession(resumeId);
        if (state.stopReason) return;
        throw new Error('Claude session ended');
      } catch (error) {
        if (state.stopReason) return;
        this.logger.error('session ended', { error });
        this.turns.onSessionLost();
        // A message sent from now on waits for the resumed session; one the lost session had read gets no answer
        this.input.detach();
        this.triggers.keepOnly(this.input.unread());
        // Its background tasks ended with the Claude Code process: offer them for restoring in the new one
        this.background.onSessionLost();
        this.interactions.abortAll();
        state.compacting = null;
        state.agents.clear();
        // Back to the main agent: best effort (a failure here must not end the loop that resumes the session)
        if (state.viewing)
          await this.bestEffort.run(
            { reason: 'back to the main agent', service: 'Telegram', operation: 'sendMessage' },
            () => this.agents.switchView(null)
          );
        // The turn is gone with the session: the watchdog must not take it for one still running
        this.activity.publishActivity(false);
        if (resumeId && /no conversation found/i.test(errorText(error, Infinity))) {
          // The saved session is gone (e.g. expired from S3): continue in a new one
          await this.say(this.i18n.t('worker.sessionNotFound'));
          resumeId = null;
          continue;
        }
        if (++restarts > WORKER.MAX_SESSION_RESTARTS) {
          await this.say(
            this.i18n.t('worker.sessionCrashLoop', { reason: ownerReason(this.i18n, error) })
          );
          state.requestStop('crash');
          return;
        }
        await this.say(
          this.i18n.t('worker.sessionRestarting', { reason: ownerReason(this.i18n, error) })
        );
        resumeId = state.meta?.sessionId ?? resumeId;
      }
    }
  }

  /** A line about the session itself: best effort, the session goes on either way. */
  private async say(text: string): Promise<void> {
    await this.bestEffort.run(
      { reason: 'session notice', service: 'Telegram', operation: 'sendMessage' },
      () => this.chat.say(text)
    );
  }
}
