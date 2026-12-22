import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { inject, injectable } from '../../../di/decorators';
import { ClaudeSdk } from '../../../clients/ClaudeSdk';
import { StateStore } from '../../../clients/aws/StateStore';
import { FAST_LANE } from '../../../constants/fastLane';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { ClaudeSessionError } from '../../../errors/ClaudeSessionError';
import { AnthropicTokenProxy } from '../../../services/AnthropicTokenProxy';
import { Chat } from '../../../services/chat/Chat';
import { ChatLog } from '../../../services/chat/ChatLog';
import { ClaudeLimitText } from '../../../services/chat/ClaudeLimitText';
import { FinalAnswers } from '../../../services/chat/FinalAnswers';
import { Interactions } from '../../../services/chat/Interactions';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import { TaintGate } from '../../../services/TaintGate';
import { TypingKeeper } from '../../../services/chat/TypingKeeper';
import { VoiceReplies } from '../../../services/voice/VoiceReplies';
import { VoiceTriggers } from '../../../services/voice/VoiceTriggers';
import { TTS_MAX_CHARS, VoiceService } from '../../../services/VoiceService';
import { ownerReason } from '../../../utils/OwnerErrorText';
import { packageFile } from '../../../utils/PackageFile';
import type { AskQuestion, IncomingMessage, PermissionAnswer } from '../../../types/chat';
import type { TelegramMessage } from '../../../types/telegram';
import type { ContextUsage } from '../../../types/settings';
import {
  LIMIT_TEXT_RE,
  mergeLimits,
  parseLimitText,
  syntheticLimitInfo,
  type ClaudeLimit,
} from '../../../utils/claude/ClaudeLimits';
import { answeredMessages, type AnsweringResult } from '../../../utils/claude/ClaudeMessages';
import { compactResultText, type CompactResult } from '../../../utils/claude/CompactText';
import { tooBigToResume } from '../../../utils/fast-lane/FastLaneInvocations';
import { checkChildEnv, checkToolList, childEnv } from '../../../utils/fast-lane/FastLaneIsolation';
import { shouldSuppressAnswer } from '../../../utils/fast-lane/HandOverMessages';
import { renderPrompt, withChatLanguage } from '../../../utils/Project';
import { languageChangedNote, type Language } from '../../../constants/i18n';
import { Translator } from '../../../i18n/Translator';
import { triggerOf, voiceReplyWanted, type VoiceTrigger } from '../../../utils/voice/VoiceMode';
import { autoCompactOptions } from '../../../utils/Settings';
import { rateWindows, type RateLimitInfo } from '../../../utils/state/StatusView';
import { BusyMarker } from './BusyMarker';
import { ClaudeProcesses } from './ClaudeProcesses';
import { FastLaneSecrets } from './FastLaneSecrets';
import { FastLaneState } from './FastLaneState';
import { EXPECTED_TOOLS, FastLaneTools } from '../tools/FastLaneTools';
import { HandOverService } from '../tools/HandOverService';
import { LimitGate } from './LimitGate';
import type { StreamMessage } from './StreamMessage';

const LOG_LINE_MAX = 1000;
const NEXT_MESSAGE_JOIN = '\n\n[Next message from the owner; answer every one of them.]\n\n';

/** What the session's options need. */
export interface SessionOptionsInput {
  environment: Record<string, string>;
  resumeId?: string | null;
  model: string;
  effort?: string | null;
  autoCompactWindow?: number | null;
  ask?: (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal }
  ) => Promise<PermissionAnswer>;
}

/** A turn that ended: the owner's messages its answer covers and what the answer is for. */
interface EndedTurn {
  owners: IncomingMessage[];
  trigger: VoiceTrigger | null;
}

const PROMPT_FILE = 'fast-lane-prompt.md';

/**
 * The fast lane's Claude Code session. It lives across invocations of the same sandbox: Lambda freezes the process
 * (and its Claude Code child) after an invocation and thaws it for the next one, so the next message goes into the
 * live session without a start. A new one is started (resumed from S3) only when there is none or its process ended.
 *
 * Isolation: Claude Code gets an environment built from scratch with only the token proxy's URL and placeholder, no
 * built-in tool but AskUserQuestion, and only the in-process tools of FastLaneTools. Both are checked before every
 * session; a failed check fails closed: the turn's messages go to the worker as they came.
 */
@injectable()
export class FastLaneSession {
  private readonly logger: Logger;
  private readonly home: string;
  private readonly workDir: string;
  private readonly debug: boolean;
  private readonly prompt: string;
  private session: Query | null = null;
  private sessionDone: Promise<void> | null = null;
  private sessionId: string | null = null;
  /** False once the live session's stream ended (its Claude Code process is gone). */
  private sessionAlive = false;
  /** The chat language the session's system prompt names. */
  private sessionLanguage: Language | null = null;
  /** Pids of the live session's Claude Code process (not killed as leftovers). */
  private sessionPids: number[] = [];
  /** Claude Code processes running just before the session started (to tell its own process apart). */
  private pidsBeforeStart: number[] = [];
  /** The auto-compact window last sent to the live session (undefined: none yet). */
  private appliedAutoCompact: number | null | undefined;
  private readonly inputQueue: SDKUserMessage[] = [];
  private wakeInput: (() => void) | null = null;

  constructor(
    @inject(ClaudeSdk) private readonly sdk: ClaudeSdk,
    @inject(FastLaneTools) private readonly tools: FastLaneTools,
    @inject(AnthropicTokenProxy) private readonly proxy: AnthropicTokenProxy,
    @inject(FastLaneSecrets) private readonly secrets: FastLaneSecrets,
    @inject(FastLaneState) private readonly state: FastLaneState,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(Chat) private readonly chat: Chat,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(VoiceReplies) private readonly voiceReplies: VoiceReplies,
    @inject(VoiceTriggers) private readonly triggers: VoiceTriggers,
    @inject(ChatLog) private readonly chatLog: ChatLog,
    @inject(ClaudeLimitText) private readonly limitText: ClaudeLimitText,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(FinalAnswers) private readonly answers: FinalAnswers,
    @inject(TypingKeeper) private readonly typing: TypingKeeper,
    @inject(TaintGate) private readonly taint: TaintGate,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(LimitGate) private readonly limitGate: LimitGate,
    @inject(BusyMarker) private readonly busy: BusyMarker,
    @inject(ClaudeProcesses) private readonly processes: ClaudeProcesses,
    @inject(StateStore) private readonly store: StateStore,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneSession');
    this.home = config.string('FAST_LANE_HOME', FAST_LANE.HOME);
    this.workDir = join(this.home, 'work');
    this.debug = config.string('FAST_LANE_CLAUDE_DEBUG', '') === '1';
    this.prompt = renderPrompt(readFileSync(packageFile(PROMPT_FILE), 'utf8'));
  }

  // ------------------------------------------------------------------------------------------ state

  /** There is a session object (alive or not). */
  public get exists(): boolean {
    return this.session !== null;
  }

  public get alive(): boolean {
    return this.sessionAlive;
  }

  public get pids(): number[] {
    return this.sessionPids;
  }

  /** The live session's context usage, or null without one. */
  public async ownContext(): Promise<ContextUsage | null> {
    return this.session && this.sessionAlive ? this.contextUsage() : null;
  }

  /** The session's context usage (best effort: null when it cannot tell). */
  public async contextUsage(): Promise<ContextUsage | null> {
    const session = this.session;
    if (!session) return null;
    const usage = await this.bestEffort.run(
      { reason: 'context usage', service: 'Claude', operation: 'getContextUsage' },
      () =>
        (session.getContextUsage as (options: object) => Promise<unknown>)({
          detail: 'summary',
        }) as Promise<ContextUsage>
    );
    return usage ?? null;
  }

  /**
   * A note for the next prompt when the chat language changed since the session started (its system prompt names the
   * old one): once, then the session counts as switched.
   */
  public languageNote(): string | null {
    if (!this.session || this.sessionLanguage === this.i18n.current) return null;
    this.sessionLanguage = this.i18n.current;
    return languageChangedNote(this.i18n.current);
  }

  /** Its Claude Code process ended (while frozen or before): the next message starts a new one. */
  public dropDeadSession(): void {
    if (this.session && !this.sessionAlive) this.forget();
  }

  private forget(): void {
    this.session = null;
    this.sessionDone = null;
    this.state.isolationFailed = null;
    this.sessionPids = [];
  }

  // ------------------------------------------------------------------------------------------ input

  private async *userMessages(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.inputQueue.length) yield this.inputQueue.shift() as SDKUserMessage;
      await new Promise<void>((resolveWake) => (this.wakeInput = resolveWake));
      this.wakeInput = null;
    }
  }

  /** A prompt for the session (`priority` 'next': the running turn's next step); returns its uuid. */
  public send(content: string, priority?: string): string {
    const uuid = randomUUID();
    this.inputQueue.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid,
      ...(priority ? { priority } : {}),
    } as SDKUserMessage);
    this.wakeInput?.();
    return uuid;
  }

  /** The owner's messages as one prompt: until an answer covers them, they (and how to answer them) are remembered. */
  public sendOwner(content: string, messages: IncomingMessage[], priority?: string): void {
    const uuid = this.send(content, priority);
    for (const message of messages) this.state.turnMessages.push({ uuid, message });
    this.triggers.sent(uuid, triggerOf(messages));
  }

  // ------------------------------------------------------------------------------------------ start

  private async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal }
  ): Promise<PermissionAnswer> {
    if (toolName === 'AskUserQuestion')
      return this.interactions.askQuestions(input as { questions?: AskQuestion[] }, options.signal);
    // Every other tool is one of ours (allowed below); anything else is refused
    return {
      behavior: 'deny',
      message: 'Not available in the fast lane: hand the task over to the worker.',
    };
  }

  /**
   * The SDK options of the fast lane's session: no built-in tool but AskUserQuestion, only our in-process tools, no
   * settings files, no MCP servers from configuration, the environment given.
   */
  public queryOptions({
    environment,
    resumeId,
    model,
    effort,
    autoCompactWindow = null,
    ask = (toolName, input, options) => this.canUseTool(toolName, input, options),
  }: SessionOptionsInput): Options {
    mkdirSync(this.workDir, { recursive: true });
    return {
      model,
      // null: the model's own effort (/effort default)
      ...(effort ? { effort } : {}),
      // The auto-compact window (/autocompact): Claude Code takes it at session start; null: its own default
      ...autoCompactOptions(autoCompactWindow),
      cwd: this.workDir,
      ...(resumeId ? { resume: resumeId } : {}),
      tools: [...FAST_LANE.BUILTIN_TOOLS],
      allowedTools: EXPECTED_TOOLS.filter((name) => name.startsWith('mcp__')),
      mcpServers: { [FAST_LANE.MCP_NAME]: this.tools.mcpServer() },
      strictMcpConfig: true,
      settingSources: [],
      canUseTool: ask,
      permissionMode: 'default',
      // Never recorded: by default Claude Code keeps the prompt and the tools a session started with, so a resumed one
      // (days old) would not know what a new version of the image changed in them
      systemPrompt: {
        type: 'custom',
        prompt: withChatLanguage(this.prompt, this.i18n.current),
        snapshot: false,
      },
      env: environment,
      stderr: (data: string) =>
        this.logger.info(`claude: ${String(data).trim().slice(0, LOG_LINE_MAX)}`),
      // Claude Code's debug log to stderr while FAST_LANE_CLAUDE_DEBUG=1: what its start waits on in the Lambda
      ...(this.debug ? { extraArgs: { 'debug-to-stderr': null } } : {}),
    } as Options;
  }

  /** Claude Code's environment, built from scratch; throws when it fails its self-check (fail closed). */
  private environment(): Record<string, string> {
    const environment = childEnv({
      home: this.home,
      proxyUrl: this.proxy.url,
      placeholder: this.proxy.placeholder,
    });
    const problems = checkChildEnv(environment, {
      placeholder: this.proxy.placeholder,
      secrets: this.secrets.values(),
    });
    if (problems.length)
      throw new ClaudeSessionError(
        `isolation self-check: ${problems.join('; ')}`,
        'isolationCheck',
        1
      );
    return environment;
  }

  /** How Claude Code runs here, for a session of its own next to the lane's (a model check). */
  public claudeProcess(): Options {
    mkdirSync(this.workDir, { recursive: true });
    return { cwd: this.workDir, env: this.environment() };
  }

  /** Start the session (resumed from S3 when its transcript is there); fails closed on the environment self-check. */
  public async start(): Promise<void> {
    mkdirSync(this.workDir, { recursive: true });
    const restoreStart = Date.now();
    const resumeId = await this.restore();
    this.logger.info('fast-lane-session-restore', {
      timing: 'fast-lane-session-restore',
      ms: Date.now() - restoreStart,
      resumed: Boolean(resumeId),
    });
    const environment = this.environment();
    this.pidsBeforeStart = this.processes.list();
    this.sessionPids = [];
    this.sessionAlive = true;
    const settings = this.state.settings;
    this.session = this.sdk.query({
      prompt: this.userMessages(),
      options: this.queryOptions({
        environment,
        resumeId,
        model: settings.model,
        effort: settings.effort,
        autoCompactWindow: settings.autoCompactWindow ?? null,
      }),
    });
    this.appliedAutoCompact = settings.autoCompactWindow ?? null;
    this.sessionLanguage = this.i18n.current;
    this.sessionDone = this.consume()
      .catch(async (error: unknown) => {
        this.logger.error('session failed', { error });
        this.state.turnActive = false;
        this.state.compacting = null;
        this.triggers.keepOnly([]);
        const queued = this.state.afterCompact.splice(0).map((item) => item.message);
        // The messages of the broken turn go to the worker as they came (fail closed), none waits for an answer
        for (const owner of [...this.state.takeUnanswered(), ...queued])
          await this.handOver.failClosed(owner, `session failed: ${String(error)}`);
      })
      .finally(() => {
        this.sessionAlive = false;
      });
  }

  /** The stream of the session: the isolation check on init, the answer of each turn to the chat. */
  private async consume(): Promise<void> {
    const session = this.session as Query;
    let answer = '';
    // The plan limit that refused this turn (its rate-limit event), until the turn's result
    let refused: ClaudeLimit | null = null;
    for await (const raw of session) {
      const message = raw as unknown as StreamMessage;
      if (message.session_id) this.sessionId = message.session_id;
      const timing = this.state.turnTiming;
      if (message.type === 'system' && message.subtype === 'init') {
        if (!this.sessionPids.length)
          this.sessionPids = this.processes
            .list()
            .filter((pid) => !this.pidsBeforeStart.includes(pid));
        if (timing && !timing.sdkReadyMs) timing.sdkReadyMs = Date.now() - timing.start;
        const { unexpected, missing } = checkToolList(message.tools, EXPECTED_TOOLS);
        if (unexpected.length || missing.length) {
          this.state.isolationFailed = `tools: unexpected ${unexpected.join(', ') || '-'}; missing ${missing.join(', ') || '-'}`;
          this.logger.error(`isolation self-check failed: ${this.state.isolationFailed}`);
          await this.bestEffort.run(
            { reason: 'interrupt a refused session', service: 'Claude', operation: 'interrupt' },
            () => session.interrupt()
          );
          session.close();
          // Fail closed at once: the messages of this turn go to the worker as they came, nothing waits for an answer
          this.state.turnActive = false;
          this.state.turnTiming = null;
          this.triggers.keepOnly([]);
          for (const owner of this.state.takeUnanswered())
            await this.handOver.failClosed(
              owner,
              `isolation self-check: ${this.state.isolationFailed}`
            );
          return;
        }
      }
      if (message.type === 'rate_limit_event') {
        const info = message.rate_limit_info as RateLimitInfo & { status?: string };
        this.state.planWindows = { ...this.state.planWindows, ...rateWindows(info) };
        if (info.status === 'rejected')
          refused = { type: info.rateLimitType ?? null, resetsAt: info.resetsAt ?? null };
        else if (info.status) refused = null;
      }
      // Claude Code's refusal of the request (a synthetic message): the exact reset of the limit
      const synthetic = syntheticLimitInfo(message);
      if (synthetic && !message.parent_tool_use_id)
        refused = mergeLimits(
          { type: synthetic.rateLimitType ?? null, resetsAt: synthetic.resetsAt ?? null },
          refused
        );
      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        const parts = (message.message?.content ?? []).filter((item) => item.type === 'text');
        if (parts.length) answer = parts.map((item) => item.text).join('\n');
        if (parts.length && timing && !timing.firstTextMs)
          timing.firstTextMs = Date.now() - timing.start;
      }
      if (message.type === 'result') {
        const turn = this.endTurn(message);
        const failed = Boolean(message.is_error) || message.subtype !== 'success';
        const limited = this.limitLine(
          (typeof message.result === 'string' && message.result) || answer,
          failed,
          refused
        );
        answer = '';
        refused = null;
        if (this.state.compacting) await this.finishCompact(message as CompactResult);
        else if (limited.refused) await this.finishRefusedTurn(limited.text, turn);
        else await this.finishTurn(limited.text, Boolean(message.is_error), turn);
        // A message queued behind this turn has its own now
        if (this.state.turnActive) this.typing.start();
        // The answer (and any hand-over of this turn) is out: the owner's next message may go straight to the worker
        if (!this.state.turnActive) await this.busy.sync(false);
      }
    }
  }

  // ------------------------------------------------------------------------------------------ answers

  /**
   * The turn of a result is over: the owner's messages it answers and what the answer is for. A message sent meanwhile
   * that Claude Code did not let the turn read gets a turn of its own right after, so the lane stays in a turn. A result
   * that names no message (written outside a turn) ends them all.
   */
  private endTurn(result: AnsweringResult): EndedTurn {
    const { state } = this;
    const answered = answeredMessages(result);
    const uuids = answered.length ? answered : state.turnMessages.map((item) => item.uuid);
    const owners = state.takeAnswered(uuids);
    state.turnActive = state.turnMessages.length > 0;
    return { owners, trigger: this.triggers.take(uuids) };
  }

  /**
   * A turn the plan limit refused answers with the limit's line in the chat language (the window, the reset in the
   * owner's zone, the bot's commands still work), the same line as the worker's, never Claude Code's English text
   * ("You've hit your 5-hour limit · resets 1am (UTC)"). Any other answer stays as it is.
   */
  private limitLine(
    text: string,
    failed: boolean,
    refused: ClaudeLimit | null
  ): { text: string; refused: boolean } {
    if (!failed || (!refused && !LIMIT_TEXT_RE.test(text))) {
      // A turn that passed: no limit any more
      if (!failed) this.state.claudeLimit = null;
      return { text, refused: false };
    }
    this.logger.warn(`turn refused by the plan limit: ${text.slice(0, LOG_LINE_MAX)}`);
    // Known until its reset: the owner's next messages do not start a turn (LimitGate)
    this.state.claudeLimit = mergeLimits(refused, parseLimitText(text));
    return { text: this.limitText.refusedLine(this.state.claudeLimit), refused: true };
  }

  /**
   * A turn the plan limit refused: its owner messages begin the continuation (LimitGate.onRefusedTurn: queued, sent to
   * Claude after the reset) and the answer is the limit line with "✖️ Don't continue" (or "📥 Queued" when one was
   * already waiting); with nothing to continue, the plain limit line `line`. One line per refused turn.
   */
  private async finishRefusedTurn(line: string, turn: EndedTurn): Promise<void> {
    const answer = await this.limitGate.onRefusedTurn(this.state.claudeLimit, turn.owners);
    if (!answer?.keyboard) {
      await this.finishTurn(answer?.text ?? line, true, turn);
      return;
    }
    const { keyboard } = answer;
    await this.finishTurn(answer.text, true, turn, (shown) =>
      this.chat.call<TelegramMessage>('sendMessage', { text: shown, reply_markup: keyboard })
    );
  }

  private async finishTurn(
    answerText: string,
    failed: boolean,
    { owners, trigger }: EndedTurn,
    send: (shown: string) => Promise<TelegramMessage | null> = (shown) => this.chat.say(shown)
  ): Promise<void> {
    const state = this.state;
    // The answer (or nothing, when every message was handed over) goes out now: no more "typing…"
    this.typing.stop();
    const split = this.voice.splitVoiceBlock(answerText ?? '');
    let shown = split.text;
    const { spoken } = split;
    // Every message of the turn went to the worker: its answer is the one the owner gets (no "handed over" duplicate)
    if (
      shown &&
      !failed &&
      shouldSuppressAnswer({ ...state.turnHandovers, messages: owners.length })
    ) {
      this.logger.info(`answer not sent (every message handed over): ${shown.slice(0, 300)}`);
      shown = '';
    }
    state.newTurn();
    let answerMessageId: number | null = null;
    // Telegram unavailable through the retries: the answer is kept and sent once it answers again (the session goes on)
    if (shown) {
      answerMessageId = (await this.answers.deliver(shown, () => send(shown)))?.message_id ?? null;
      if (state.turnTiming) state.turnTiming.answerSentMs = Date.now() - state.turnTiming.start;
      state.lastAnswerAt = new Date().toISOString();
      await this.chatLog.append('fast-lane', shown);
    } else if (failed) {
      const failedLine = this.i18n.t('fastLane.answerFailed');
      await this.answers.deliver(failedLine, () => this.chat.say(failedLine));
    }
    if (state.turnTiming) {
      const { start: _start, ...fields } = state.turnTiming;
      this.logger.info('fast-lane-turn', {
        timing: 'fast-lane-turn',
        ...fields,
        failed: Boolean(failed),
      });
      state.turnTiming = null;
    }
    void this.pinned.update();
    if (
      shown &&
      !failed &&
      this.secrets.googleKey &&
      voiceReplyWanted(this.voice.voiceMode(), trigger)
    ) {
      // In the background: the next message is taken at once, voices keep the order of their answers, each is a
      // reply to its own text answer
      void this.voiceReplies.enqueue(
        (spoken ?? this.voice.speakable(shown)).slice(0, TTS_MAX_CHARS * 2),
        answerMessageId
      );
    }
  }

  // ------------------------------------------------------------------------------------------ settings

  /** A new working time zone of the owner (/timezone): this lane's notes and pinned status use it from now on. */
  public applyTimeZone(timeZone: string): void {
    this.state.settings = { ...this.state.settings, timeZone };
  }

  /**
   * A new model / effort / auto-compact window of the fast lane (its /model, /effort, /autocompact): the live session
   * takes model and effort for the next answer. The window is sent too, but Claude Code takes it only at session
   * start: it applies from the fast lane's next session. False (nothing changed, the owner told) when the live session
   * refused the model: it would go on answering with the old one while the settings named the new.
   */
  public async applyFastLane({
    model,
    effort,
    autoCompactWindow = null,
  }: {
    model: string;
    effort: string | null;
    autoCompactWindow?: number | null;
  }): Promise<boolean> {
    if (!(await this.switchModel(model))) return false;
    this.state.settings = { ...this.state.settings, model, effort, autoCompactWindow };
    void this.pinned.update();
    const session = this.session;
    if (!session) return true;
    await this.bestEffort.run(
      { reason: 'effort of the live session', service: 'Claude', operation: 'applyFlagSettings' },
      () => session.applyFlagSettings({ effortLevel: effort ?? null } as never)
    );
    await this.applyAutoCompact(autoCompactWindow);
    return true;
  }

  /** The live session answers with `model` from now on; true without one too (the next session starts with it). */
  private async switchModel(model: string): Promise<boolean> {
    if (!this.session || !this.sessionAlive) return true;
    try {
      await this.session.setModel(model);
      return true;
    } catch (error) {
      this.logger.warn(`model ${model} refused by the live session`, { error });
      // Its model did not change (an effort change), or the session ended meanwhile: nothing to refuse
      if (model === this.state.settings.model || !this.sessionAlive) return true;
      await this.chat.say(
        this.i18n.t('settings.modelRefused', { model, reason: ownerReason(this.i18n, error) })
      );
      return false;
    }
  }

  /** Send a changed auto-compact window to the live session (best effort; see applyFastLane). */
  public async applyAutoCompact(value: number | null): Promise<void> {
    const session = this.session;
    if (!session || !this.sessionAlive || value === this.appliedAutoCompact) return;
    this.appliedAutoCompact = value;
    await this.bestEffort.run(
      {
        reason: 'auto-compact window of the live session',
        service: 'Claude',
        operation: 'applyFlagSettings',
      },
      () => session.applyFlagSettings({ autoCompactWindow: value ?? null } as never)
    );
  }

  // ------------------------------------------------------------------------------------------ /compact

  /**
   * `/compact` with the lane switch on the fast lane (⚡): this lane compacts its own live Claude Code session. The owner's "/"
   * messages never reach the SDK; this handler-made `/compact` is the only command the session gets.
   */
  public async compactOwn(instructions = ''): Promise<string> {
    if (!this.session || !this.sessionAlive || this.state.isolationFailed) {
      await this.chat.say(this.i18n.t('fastLane.compactNoSession'));
      return 'no session';
    }
    if (this.state.turnActive) {
      await this.chat.say(this.i18n.t('fastLane.compactBusy'));
      return 'busy';
    }
    const before = await this.contextUsage();
    this.state.compacting = { before };
    this.state.turnActive = true;
    this.send(`/compact${instructions ? ` ${String(instructions).trim()}` : ''}`);
    return 'started';
  }

  /** The end of this lane's own compaction: context before → after, in one line (no answer of the model). */
  private async finishCompact(result: CompactResult): Promise<void> {
    const state = this.state;
    const before = state.compacting?.before ?? null;
    state.compacting = null;
    this.typing.stop();
    const after = await this.contextUsage();
    if (result.subtype !== 'success' || result.is_error)
      this.logger.warn(`compact failed: ${result.subtype}`, { errors: result.errors ?? [] });
    await this.chat.say(compactResultText(this.i18n, result, before, after, 'f'));
    void this.pinned.update();
    // Messages that came meanwhile: their turn starts now
    const queued = state.afterCompact.splice(0);
    if (queued.length) {
      state.turnActive = true;
      this.taint.newTurn();
      state.newTurn();
      this.typing.start();
      this.sendOwner(
        queued.map((item) => item.prompt).join(NEXT_MESSAGE_JOIN),
        queued.map((item) => item.message)
      );
    }
  }

  // ------------------------------------------------------------------------------------------ save / end

  /** The transcript of a session id under Claude Code's projects directory, or null. */
  private findTranscript(id: string | null): string | null {
    const projects = join(this.home, '.claude', 'projects');
    if (!id || !existsSync(projects)) return null;
    for (const dir of readdirSync(projects)) {
      const path = join(projects, dir, `${id}.jsonl`);
      if (existsSync(path)) return path;
    }
    return null;
  }

  /** Restore the fast lane's session from S3 (a fresh one when there is none or it got too big). */
  private async restore(): Promise<string | null> {
    const saved = await this.bestEffort.run(
      { reason: 'saved session read', service: 'S3', operation: 'getObject' },
      () => this.store.getJson<{ sessionId?: string }>(FAST_LANE.SESSION_KEY)
    );
    if (!saved?.sessionId) return null;
    const transcript = await this.bestEffort.run(
      { reason: 'saved transcript read', service: 'S3', operation: 'getObject' },
      () => this.store.getObject(FAST_LANE.TRANSCRIPT_KEY)
    );
    if (!transcript || tooBigToResume(Buffer.byteLength(transcript.text))) return null;
    // Claude Code keeps a session under projects/<cwd with "/" as "-">/
    const dir = join(this.home, '.claude', 'projects', this.workDir.replace(/[^A-Za-z0-9]/g, '-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${saved.sessionId}.jsonl`), transcript.text);
    return saved.sessionId;
  }

  /** Save the session's transcript and id to S3 (critical: a lost save loses the conversation). */
  public async save(): Promise<void> {
    if (!this.sessionId) return;
    const path = this.findTranscript(this.sessionId);
    if (!path) return;
    await this.store.put(FAST_LANE.TRANSCRIPT_KEY, readFileSync(path));
    await this.store.putJson(FAST_LANE.SESSION_KEY, {
      sessionId: this.sessionId,
      savedAt: new Date().toISOString(),
    });
  }

  /** Whether the session is kept for the next invocation of this sandbox (alive, no turn running, its checks passed). */
  public keepable(): boolean {
    return (
      Boolean(this.session) &&
      this.sessionAlive &&
      !this.state.turnActive &&
      !this.state.isolationFailed
    );
  }

  /** Close a session that is not kept and wait (a while) for its end. */
  public async close(waitMs: number): Promise<void> {
    this.session?.close();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.sessionDone, new Promise((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
  }

  /** The invocation ends without keeping the session. */
  public discard(): void {
    this.forget();
  }
}
