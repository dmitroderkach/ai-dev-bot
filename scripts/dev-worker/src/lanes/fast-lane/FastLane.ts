import { mkdirSync, rmSync } from 'node:fs';
import { Translator } from '../../i18n/Translator';
import { join } from 'node:path';
import { fastLaneLanguageNote } from '../../constants/i18n';
import { inject, injectable } from '../../di/decorators';
import { QueueClient } from '../../clients/aws/QueueClient';
import { StateStore } from '../../clients/aws/StateStore';
import { FastLaneCommands } from './commands/FastLaneCommands';
import { FAST_LANE } from '../../constants/fastLane';
import { STATE_KEYS } from '../../constants/state';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import { FailureReporter } from '../../core/FailureReporter';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { TelegramGate } from '../../core/TelegramGate';
import { TelegramOutage } from '../../core/TelegramOutage';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import { AnthropicTokenProxy } from '../../services/AnthropicTokenProxy';
import { Chat } from '../../services/chat/Chat';
import { ChatLog } from '../../services/chat/ChatLog';
import { IncomingAssembler } from '../../services/chat/IncomingAssembler';
import { Interactions } from '../../services/chat/Interactions';
import { OwnerTimeZone } from '../../services/chat/OwnerTimeZone';
import { PendingWork } from '../../services/chat/PendingWork';
import { PinnedStatus } from '../../services/chat/PinnedStatus';
import { SeriesConfirmations } from '../../services/schedule/SeriesConfirmations';
import { ClaudeTokenIdentity } from '../../services/limits/ClaudeTokenIdentity';
import { SimulatedLimitState } from '../../services/limits/SimulatedLimitState';
import { LIMIT_SIMULATION } from '../../constants/limits';
import { FAILURES } from '../../constants/failures';
import { TaintGate } from '../../services/TaintGate';
import { TypingKeeper } from '../../services/chat/TypingKeeper';
import { VoiceSettings } from '../../services/voice/VoiceSettings';
import { VoiceTriggers } from '../../services/voice/VoiceTriggers';
import { GeminiSpeechBudget } from '../../services/voice/GeminiSpeechBudget';
import { voiceNote, VoiceService } from '../../services/VoiceService';
import type { IncomingMessage } from '../../types/chat';
import type { MetaFile, SettingsFile } from '../../types/settings';
import type { TelegramMessage } from '../../types/telegram';
import { stripCallbackPrefix } from '../../utils/fast-lane/FastLaneCallbacks';
import { triggerOf, voiceReplyWanted } from '../../utils/voice/VoiceMode';
import { resolveSettings, SETTINGS_KEY } from '../../utils/Settings';
import { parseCallback } from '../../utils/telegram/TelegramFormat';
import { BusyMarker } from './session/BusyMarker';
import { ClaudeProcesses } from './session/ClaudeProcesses';
import { FastLaneNotes } from './session/FastLaneNotes';
import { FastLaneSecrets } from './session/FastLaneSecrets';
import { FastLaneSession } from './session/FastLaneSession';
import { FastLaneState } from './session/FastLaneState';
import { FastLaneChatMenu } from './chat/FastLaneChatMenu';
import { FastLaneStatus } from './chat/FastLaneStatus';
import { FastLaneWorkerLink } from './commands/FastLaneWorkerLink';
import { LimitGate } from './session/LimitGate';
import { HandOverService } from './tools/HandOverService';

/**
 * The event of one invocation (dev-bot's wake-up, a status refresh, a series to confirm; telegram-setup's menu refresh
 * after a deploy).
 */
export interface FastLaneEvent {
  wake?: boolean;
  action?: 'refresh_status' | 'confirm_series' | 'refresh_menu';
  id?: string;
}

/** What the Lambda runtime gives an invocation. */
export interface InvocationContext {
  deadline?: number;
  requestId?: string | null;
}

const NEXT_MESSAGE_NOTE =
  '[New message from the owner while you were answering. Answer it too, together with the earlier one(s): none goes unanswered.]';

/**
 * One invocation of the fast lane (docs/DEV_WORKER.md "Fast lane"): dev-bot puts the owner's message into the fast
 * lane's FIFO queue and invokes it with { wake: true }; the handler then receives and answers (messages written while
 * it answers join the running turn) until it is idle for IDLE_SECONDS or close to its deadline, saves its own Claude
 * session to S3 and returns. One boundary per message: a message that fails is reported and handed over to the worker
 * as it came (fail closed), the loop goes on.
 */
@injectable()
export class FastLane {
  private readonly logger: Logger;
  private readonly queueUrl: string;
  private readonly idleMs: number;
  private readonly inboxDir: string;
  private initialized = false;

  constructor(
    @inject(FastLaneSecrets) private readonly secrets: FastLaneSecrets,
    @inject(FastLaneState) private readonly state: FastLaneState,
    @inject(FastLaneSession) private readonly session: FastLaneSession,
    @inject(FastLaneCommands) private readonly commands: FastLaneCommands,
    @inject(FastLaneWorkerLink) private readonly workerLink: FastLaneWorkerLink,
    @inject(SeriesConfirmations) private readonly confirmations: SeriesConfirmations,
    @inject(FastLaneNotes) private readonly notes: FastLaneNotes,
    @inject(FastLaneStatus) private readonly status: FastLaneStatus,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(LimitGate) private readonly limitGate: LimitGate,
    @inject(BusyMarker) private readonly busy: BusyMarker,
    @inject(ClaudeProcesses) private readonly processes: ClaudeProcesses,
    @inject(AnthropicTokenProxy) private readonly proxy: AnthropicTokenProxy,
    @inject(ClaudeTokenIdentity) private readonly tokenIdentity: ClaudeTokenIdentity,
    @inject(Chat) private readonly chat: Chat,
    @inject(ChatLog) private readonly chatLog: ChatLog,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(IncomingAssembler) private readonly incoming: IncomingAssembler,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(GeminiSpeechBudget) private readonly speechBudget: GeminiSpeechBudget,
    @inject(VoiceSettings) private readonly voiceSettings: VoiceSettings,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(PendingWork) private readonly replies: PendingWork,
    @inject(VoiceTriggers) private readonly triggers: VoiceTriggers,
    @inject(TypingKeeper) private readonly typing: TypingKeeper,
    @inject(TaintGate) private readonly taint: TaintGate,
    @inject(QueueClient) private readonly queue: QueueClient,
    @inject(StateStore) private readonly store: StateStore,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(TelegramGate) private readonly telegramGate: TelegramGate,
    @inject(TelegramOutage) private readonly outage: TelegramOutage,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(SimulatedLimitState) private readonly simulatedLimit: SimulatedLimitState,
    @inject(FastLaneChatMenu) private readonly chatMenu: FastLaneChatMenu,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLane');
    this.queueUrl = config.string('QUEUE_URL', '');
    this.idleMs = config.number('IDLE_SECONDS', FAST_LANE.IDLE_SECONDS) * 1000;
    this.inboxDir = config.string('CHAT_INBOX_DIR', join(FAST_LANE.HOME, 'inbox'));
  }

  private timing(name: string, fields: Record<string, unknown>): void {
    this.logger.info(name, { timing: name, ...fields });
  }

  /** The chat and the token proxy, once per sandbox; the inbox for this invocation. */
  private async initChat(): Promise<void> {
    mkdirSync(this.inboxDir, { recursive: true });
    if (!this.initialized) {
      this.initialized = true;
      // The voice settings are shared with the worker (settings.json `shared`; a running worker gets a control
      // message): a change is written in the background and awaited before the invocation ends
      this.voiceSettings.persist = (patch) => {
        this.state.settingWrites = this.state.settingWrites
          .then(() => this.workerLink.setShared(patch))
          .catch((error: unknown) =>
            this.failures.critical({
              what: 'failure.saveVoiceSettings',
              service: 'S3',
              operation: 'updateObject',
              error,
            })
          );
      };
      // A new figure of the Gemini speech budget: the pinned status shows it
      this.speechBudget.onUsageChanged = () => void this.pinned.update();
      this.pinned.configure(this.status);
      this.proxy.onError = (line) => this.logger.warn(line);
      // The plan limits this lane sees and the continuation record it writes belong to its token
      this.tokenIdentity.set(this.secrets.claudeToken);
      // The simulated limit ended (/simlimit off): the limit this lane remembered from its refusals is gone too
      this.simulatedLimit.onEnded = () => {
        this.state.claudeLimit = null;
      };
    }
    if (!this.proxy.started) await this.proxy.start(this.secrets.claudeToken);
  }

  /** The fast lane's model and effort (state/settings.json, fastLane.*) and the shared voice / time zone settings. */
  private async loadSettings(): Promise<void> {
    const read = <T>(key: string) =>
      this.bestEffort
        .run({ reason: 'settings read', service: 'S3', operation: 'getObject' }, () =>
          this.store.getJson<T>(key)
        )
        .then((value) => value ?? null);
    const [own, meta] = await Promise.all([
      read<SettingsFile>(SETTINGS_KEY),
      read<MetaFile>(STATE_KEYS.META),
      this.loadSimulatedLimit(),
    ]);
    const resolved = resolveSettings(own, meta);
    this.state.settings = { ...resolved.fastLane, timeZone: resolved.shared.timeZone };
    this.zone.set(resolved.shared.timeZone);
    this.i18n.setLanguage(resolved.shared.language);
    this.voiceSettings.load({
      voiceMode: resolved.shared.voiceMode,
      voiceName: resolved.shared.voiceName,
      voiceModel: resolved.shared.voiceModel,
    });
    // A window the worker's /autocompact set for this lane meanwhile: sent to the live session (next session otherwise)
    await this.session.applyAutoCompact(this.state.settings.autoCompactWindow ?? null);
  }

  /**
   * The template's own stack: the simulated limit (/simlimit, its fast lane copy) read at each invocation and again as
   * messages arrive (`cached`: a read of the last CACHE_MS is taken as current); while it lasts this lane's token proxy
   * refuses its Claude like the plan limit, so the lane's own limit path runs. Any other stack reads nothing.
   */
  private async loadSimulatedLimit(cached = false): Promise<void> {
    if (!this.simulatedLimit.enabled) return;
    await this.bestEffort.run(
      { reason: 'simulated limit', service: 'S3', operation: 'getObject' },
      () =>
        cached
          ? this.simulatedLimit.refresh(LIMIT_SIMULATION.FAST_LANE_KEY)
          : this.simulatedLimit.load(LIMIT_SIMULATION.FAST_LANE_KEY)
    );
  }

  /** One invocation: receive and answer until idle (or close to the deadline), then save the session. */
  public async handle(
    event: FastLaneEvent | null | undefined,
    context: InvocationContext = {}
  ): Promise<unknown> {
    const deadline = context.deadline ?? Date.now() + FAST_LANE.DEFAULT_DEADLINE_MS;
    // A Telegram call never waits for its flood control past this invocation's end
    this.telegramGate.setDeadline(deadline - FAST_LANE.DEADLINE_MARGIN_MS);
    this.state.deadline = deadline;
    const invoked = Date.now();
    if (event?.action === 'refresh_status') {
      // dev-bot started or saw a stopped worker: redraw the pinned status (both lanes, from S3) and nothing else
      await this.initChat();
      await this.loadSettings();
      await this.pinned.update();
      this.timing('fast-lane-refresh-status', { ms: Date.now() - invoked });
      return { refreshed: true };
    }
    if (event?.action === 'refresh_menu') {
      // telegram-setup after a deploy: the owner chat's menu set in the chat language when it is not the one set last,
      // and nothing else (no status redraw, no message)
      await this.loadSettings();
      const set = await this.keepChatMenuCurrent(() => this.chatMenu.refresh());
      this.timing('fast-lane-refresh-menu', { ms: Date.now() - invoked });
      if (set === undefined) return { menu: 'failed' };
      return { menu: set ? 'set' : 'current' };
    }
    if (event?.action === 'confirm_series') {
      // dev-bot found a draft series the worker wrote: the owner gets its rule, the next dates and the buttons
      await this.initChat();
      await this.loadSettings();
      let sent = false;
      try {
        sent = await this.confirmations.announce(String(event.id));
      } catch (error) {
        await this.failures.critical({
          what: 'failure.announceSeries',
          service: error instanceof ExternalServiceError ? error.service : 'fast-lane',
          operation: 'announceSeries',
          error,
        });
      }
      this.timing('fast-lane-confirm-series', { ms: Date.now() - invoked });
      return { announced: Boolean(sent) };
    }
    // A voice reply is waited for up to this moment at the end (settle): its synthesis stays within it
    this.voice.setSpeechDeadline(deadline - FAST_LANE.VOICE_SETTLE_MARGIN_MS);
    this.session.dropDeadSession();
    this.timing('fast-lane-session', { reused: this.session.exists });
    this.timing('fast-lane-leftovers', {
      count: this.processes.killLeftovers(this.session.exists ? this.session.pids : [], (line) =>
        this.logger.info(line)
      ),
    });
    await this.initChat();
    await this.loadSettings();
    this.timing('fast-lane-init', { ms: Date.now() - invoked });
    // Google's Gemini speech budget (Pub/Sub), in the background: awaited (10 s at most) only before the end
    const budgetPull = this.speechBudget.pullSpeechBudgetIfDue();
    let lastActivity = Date.now();
    let handled = 0;
    for (;;) {
      if (Date.now() > deadline - FAST_LANE.DEADLINE_MARGIN_MS) break;
      // Not idle while a turn runs, a question waits for the owner or a voice reply is still being made / sent
      const idle =
        !this.state.turnActive && !this.interactions.getTextTarget() && !this.replies.busy();
      if (idle && Date.now() - lastActivity > this.idleMs) break;
      let messages: IncomingMessage[];
      try {
        messages = await this.receive();
      } catch (error) {
        this.logger.warn('receive failed', { error });
        continue;
      }
      const receivedAt = Date.now();
      // Mark busy before handling (dev-bot then keeps the owner's next messages here, in order)
      if (messages.some((message) => !message.callback)) {
        // Whether a plan limit holds the message back (LimitGate), read while the lane marks itself busy
        this.limitGate.prefetch();
        // A /simlimit of this invocation's: the simulated window read again (cached), usually before Claude's request
        void this.loadSimulatedLimit(true);
        // "typing…" from the receipt (also through transcription and the session start) until the answer is sent
        this.typing.start();
        await this.busy.sync(true);
      }
      for (const message of messages) {
        lastActivity = Date.now();
        handled++;
        try {
          await this.deliver(message, receivedAt);
        } catch (error) {
          // The message's boundary: logged and counted, and the message goes to the worker as it came (fail closed:
          // its line tells the owner)
          this.failures.reported({
            what: 'failure.fastLaneAnswer',
            service: error instanceof ExternalServiceError ? error.service : 'fast-lane',
            operation: 'deliver',
            error,
          });
          await this.handOver.failClosed(message, String((error as Error)?.message ?? error));
        }
      }
      if (this.state.turnActive || this.replies.busy()) lastActivity = Date.now();
      // A command, a hand-over without a turn or a button press: done once deliver returns; a running turn keeps it
      if (this.state.turnActive) this.typing.start();
      else this.typing.stop();
      // Busy while a turn runs (refreshed, dev-bot counts it only while fresh)
      await this.busy.sync(this.state.turnActive);
    }
    this.typing.stop();
    // A voice reply still on its way (the deadline cut the loop): wait for it up to the deadline's margin
    if (!(await this.replies.settle(deadline - Date.now() - FAST_LANE.VOICE_SETTLE_MARGIN_MS)))
      this.logger.warn('a voice reply was still pending when the invocation ended');
    await this.busy.sync(false);
    // The owner chat's command menu kept current, once per sandbox (after the answers: it never delays one)
    await this.keepChatMenuCurrent(() => this.chatMenu.ensureCurrent());
    let budgetTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      budgetPull,
      new Promise((r) => (budgetTimer = setTimeout(r, FAST_LANE.BUDGET_PULL_WAIT_MS))),
    ]);
    clearTimeout(budgetTimer);
    this.interactions.abortAll();
    await this.state.settingWrites;
    await this.end();
    // Kept answers go out with the first call Telegram answers, in this invocation or a later one of this sandbox
    if (this.outage.pending)
      this.logger.warn('answers kept for Telegram, still unavailable', {
        answers: this.outage.pending,
      });
    this.logger.info(`invocation done: ${handled} message(s)`);
    return { handled, wake: Boolean(event?.wake) };
  }

  /** A check of the owner chat's command menu (FastLaneChatMenu), best effort: undefined when it failed. */
  private keepChatMenuCurrent<T>(check: () => Promise<T>): Promise<T | undefined> {
    return this.bestEffort.run(
      {
        reason: 'command menu kept current',
        service: FAILURES.TELEGRAM_SERVICE,
        operation: 'setMyCommands',
      },
      check
    );
  }

  /** The end of an invocation: the session kept or closed, saved, leftovers killed, the turn state reset. */
  private async end(): Promise<void> {
    // Kept for the next invocation of this sandbox unless a turn still runs (the deadline) or it failed its checks
    const keep = this.session.keepable();
    if (this.session.exists) {
      if (!keep) await this.session.close(FAST_LANE.SESSION_END_WAIT_MS);
      const saveStart = Date.now();
      try {
        await this.session.save();
      } catch (error) {
        await this.failures.critical({
          what: 'failure.saveFastLaneSession',
          service: 'S3',
          operation: 'putObject',
          error,
        });
      }
      this.timing('fast-lane-save', { ms: Date.now() - saveStart, kept: keep });
    }
    // Nothing but the kept session's process may run on in the frozen sandbox
    const left = this.processes.killLeftovers(keep ? this.session.pids : [], (line) =>
      this.logger.info(line)
    );
    if (left)
      this.logger.info(
        `killed ${left} Claude Code process(es) still running at the end of the invocation`
      );
    if (!keep) this.session.discard();
    const state = this.state;
    state.turnActive = false;
    state.turnTiming = null;
    state.workerSeenAt = null;
    // A compaction still running at the deadline went with the closed session (never kept: turnActive)
    state.compacting = null;
    state.afterCompact.length = 0;
    // The messages a closed session had not answered went with it
    state.takeUnanswered();
    this.triggers.keepOnly([]);
    rmSync(this.inboxDir, { recursive: true, force: true });
  }

  /** The next message of the queue (deleted at once: at most once, like the worker). */
  private async receive(): Promise<IncomingMessage[]> {
    const messages = await this.queue.receive(this.queueUrl, 1, FAST_LANE.RECEIVE_WAIT_SECONDS);
    for (const message of messages) {
      // At most once: a message that breaks the fast lane is not redelivered forever
      await this.queue.delete(this.queueUrl, message.receiptHandle);
    }
    return messages.map((message) => JSON.parse(message.body) as IncomingMessage);
  }

  /** A message from the queue: a button press of ours, an answer to a waiting question, or a new prompt. */
  private async deliver(message: IncomingMessage, receivedAt: number): Promise<void> {
    // A button press is handled whole before the pinned status is redrawn (it shows what the press changed)
    if (message.callback) {
      const { message_id: messageId, data } = message.callback;
      return this.pinned.hold(() => this.deliverCallback(messageId, data));
    }
    // Commands never reach Claude Code (its built-in commands would answer)
    const command = message.attachments?.length ? '' : String(message.text ?? '').trim();
    if (command.startsWith('/')) {
      await this.chatLog.append('owner', command, { kind: 'text', lane: 'fast-lane' });
      await this.commands.handleCommand(command);
      await this.state.settingWrites;
      // /language while a turn runs: the rest of that turn is told at its next step, not only the next message
      const languageNote = this.state.turnActive ? this.session.languageNote() : null;
      if (languageNote) this.session.send(languageNote, 'next');
      this.timing('fast-lane-command', {
        name: command.split(/\s/)[0],
        ms: Date.now() - receivedAt,
      });
      return;
    }
    const audio = (message.attachments ?? []).some((a) => a.kind === 'voice' || a.kind === 'audio');
    if (this.interactions.answersPending(message)) {
      this.interactions.answerText(await this.incoming.spokenText(message));
      return;
    }
    // While Claude's plan limit lasts no turn starts (it would only be refused): the message waits for the interrupted
    // task's continuation, or gets the limit line; the worker's continuation goes to the worker, this lane's (the owner's
    // messages its Claude refused) is answered here after the reset, its messages as if they had just come
    const gate = await this.limitGate.handle(message);
    if (Array.isArray(gate)) {
      for (const queued of gate) await this.deliver(queued, receivedAt);
      return;
    }
    if (gate) return;
    let status: TelegramMessage | null = null;
    const setStatus = async (line: string) => {
      if (status) await this.chat.edit(status.message_id, line);
      else status = await this.chat.call<TelegramMessage>('sendMessage', { text: line });
    };
    let prompt: string;
    try {
      // While a voice message is transcribed, the pinned status waits: the chat shows the owner's words first
      prompt = audio
        ? await this.pinned.hold(() => this.incoming.buildPrompt(message, setStatus))
        : await this.incoming.buildPrompt(message, setStatus);
    } catch (error) {
      if (!audio) throw error;
      // Neither Gemini nor AWS Transcribe could transcribe it: the worker takes the message as it came
      this.logger.warn('fast lane transcription failed, handing the audio over', { error });
      await this.chat.say(this.i18n.t('fastLane.transcribeFailed'));
      const result = await this.handOver.handOverRaw(
        message,
        this.i18n.t('fastLane.voiceMessageReason')
      );
      if (/failed/.test(result)) await this.chat.say(this.i18n.t('fastLane.workerStartFailed'));
      return;
    }
    if (!prompt) return;
    // No Read tool here: files the owner sent are opened with view_attachment
    prompt = prompt.replaceAll('with the Read tool', 'with the view_attachment tool');
    const trigger = triggerOf([message]);
    // The worker's real state and its exchanges since this lane's previous turn (two-way sync)
    let note: string | null = null;
    try {
      note = await this.notes.workerNote();
    } catch (error) {
      this.logger.warn('worker note failed', { error });
    }
    await this.chatLog.append('owner', prompt, {
      kind: trigger,
      lane: 'fast-lane',
    });
    // The chat language on every message (not in the chat log): the model follows /language, not the language the owner
    // writes in or earlier turns of a resumed session used (seen on the candidate, 2026-12-06)
    prompt = `${prompt}\n\n${fastLaneLanguageNote(this.i18n.current)}`;
    if (note) prompt = `${note}\n\n${prompt}`;
    const state = this.state;
    if (this.secrets.googleKey && voiceReplyWanted(this.voice.voiceMode(), trigger)) {
      prompt = `${prompt}\n\n${voiceNote(this.i18n.profile.englishName)}`;
    }
    if (state.isolationFailed) throw new Error(`isolation self-check: ${state.isolationFailed}`);
    if (!state.turnTiming)
      state.turnTiming = { start: receivedAt, promptReadyMs: Date.now() - receivedAt };
    if (!this.session.exists) await this.session.start();
    // The owner switched the chat language since the session started: Claude is told once
    const languageNote = this.session.languageNote();
    if (languageNote) prompt = `${languageNote}\n\n${prompt}`;
    if (state.compacting) {
      // This lane compacts its session: the message gets its own turn right after
      state.afterCompact.push({ prompt, message });
      return;
    }
    if (state.turnActive) {
      // Not "read it first": the earlier message still needs its answer (fast-lane-prompt.md, SEVERAL MESSAGES)
      this.session.sendOwner(`${NEXT_MESSAGE_NOTE}\n\n${prompt}`, [message], 'next');
    } else {
      state.turnActive = true;
      // A new owner turn: nothing untrusted read in it yet, no hand-over yet
      this.taint.newTurn();
      state.newTurn();
      this.session.sendOwner(prompt, [message]);
    }
  }

  /** A press of one of the fast lane's buttons. */
  private async deliverCallback(messageId: number, rawData: string): Promise<void> {
    const data = stripCallbackPrefix(rawData);
    if (data === null) return;
    const parsed = parseCallback(data);
    const { kind, id, value } = parsed;
    if (kind !== 'q' && (await this.commands.handleCallback(messageId, parsed))) return;
    const entry = await this.interactions.pendingForButton(messageId, kind, id);
    if (entry && kind === 'q') await this.interactions.onQuestionButton(entry, value);
  }
}
