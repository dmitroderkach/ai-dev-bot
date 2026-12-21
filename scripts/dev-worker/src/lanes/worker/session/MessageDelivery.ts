import { chatLanguageNote } from '../../../constants/i18n';
import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { ChatLog } from '../../../services/chat/ChatLog';
import { IncomingAssembler } from '../../../services/chat/IncomingAssembler';
import { Interactions } from '../../../services/chat/Interactions';
import { voiceNote, VoiceService } from '../../../services/VoiceService';
import { VoiceTriggers } from '../../../services/voice/VoiceTriggers';
import { triggerOf, voiceReplyWanted, type VoiceTrigger } from '../../../utils/voice/VoiceMode';
import type { IncomingMessage } from '../../../types/chat';
import { AgentsView } from '../background/AgentsView';
import { ClaudeInput } from './ClaudeInput';
import { OncallNotes } from '../chat/OncallNotes';
import { InterruptedTask } from '../turns/InterruptedTask';
import { RateLimits } from '../turns/RateLimits';
import { TurnTracker } from '../turns/TurnTracker';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerSettings } from '../settings/WorkerSettings';
import { WorkerState } from './WorkerState';
import { elapsedText } from '../turns/WorkerText';

/** Longest reason of a /stop shown in the chat. */
const STOP_REASON_MAX = 200;
const MS_PER_SECOND = 1000;
/** Ends a note that starts a quiet turn: its reply never reaches the owner. */
const QUIET_NOTE = '[Worker note: nothing to answer now; this reply is not shown to the owner.]';
/** Starts the turn that continues the owner's task a plan limit interrupted (the session kept its context). */
const CONTINUE_NOTE =
  "[The plan limit has reset; continue the owner's last task from where you stopped.]";
/** The same, with the owner's messages sent while the limit lasted after it. */
const CONTINUE_WITH_MESSAGES_NOTE =
  "[The plan limit has reset; continue the owner's last task from where you stopped, then take the owner's messages below, sent while the limit lasted (oldest first): they may change or add to that task.]";
/**
 * Starts the continuation of a turn Claude started itself (for a background task's result) that a plan limit refused:
 * the notifications it was for follow, then the owner's queued messages, if any.
 */
const CONTINUE_BACKGROUND_NOTE =
  "[The plan limit has reset. Your last turn, started by the background task notifications below (not by the owner), was refused by the limit before you could act on them: take them now and continue the owner's task from there. Any owner's messages sent while the limit lasted follow them (oldest first).]";
/** Starts the turn of the owner's messages a plan limit refused (no task was interrupted). */
const REFUSED_MESSAGES_NOTE =
  "[The plan limit has reset. The owner's messages below were sent while it lasted (oldest first) and none has been answered yet: answer them now.]";

/** A message of the worker's queue (dev-bot or the fast lane wrote it). */
export interface QueuedMessage extends IncomingMessage {
  watchdog?: string;
  /** dev-bot on Hetzner: /down (the worker stops, its server stays), or a wake for a parked server (nothing to do) */
  down?: boolean;
  wake?: boolean;
  lastAnswerAt?: string;
  minutes?: number;
}

/**
 * The owner's messages into the session: the prompt (transcripts, files, replies), the notes for Claude (the fast
 * lane's exchanges since the last turn, unseen on-call reports, a new time zone, the voice reply note), and the
 * delivery itself: a new turn, or while Claude works, at its next step with the running commands moved to the
 * background (like Ctrl+B). Also `/stop`, `/compact` of the worker, the retry button of an API error and dev-bot's
 * idle watchdog.
 */
@injectable()
export class MessageDelivery {
  private readonly logger: Logger;
  private readonly voiceKey: boolean;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(Chat) private readonly chat: Chat,
    @inject(ClaudeInput) private readonly input: ClaudeInput,
    @inject(TurnTracker) private readonly turns: TurnTracker,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(InterruptedTask) private readonly interrupted: InterruptedTask,
    @inject(AgentsView) private readonly agents: AgentsView,
    @inject(IncomingAssembler) private readonly incoming: IncomingAssembler,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(VoiceTriggers) private readonly triggers: VoiceTriggers,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(OncallNotes) private readonly oncall: OncallNotes,
    @inject(ChatLog) private readonly chatLog: ChatLog,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('MessageDelivery');
    this.voiceKey = Boolean(config.string('GOOGLE_TTS_API_KEY'));
  }

  /** One JSON line per delivered message: how long it took from the owner's message and from SQS to the session. */
  private logTiming(message: QueuedMessage, receivedAt: number, kind: string): void {
    const now = Date.now();
    this.logger.info('worker-deliver', {
      timing: 'worker-deliver',
      kind,
      fromReceiveMs: now - receivedAt,
      fromOwnerMs: message.date ? now - message.date * MS_PER_SECOND : null,
      handover: Boolean(message.handover),
    });
  }

  /** Deliver one message from the owner; while Claude works, its running commands go to the background first. */
  public async deliver(message: QueuedMessage, receivedAt = Date.now()): Promise<void> {
    const { state } = this;
    // The fast lane's /autocompact for the worker is read here (no control message carries it)
    await this.settings.syncBeforeTurn();
    // The scheduled task that continues the task a plan limit interrupted (its text is not for Claude), or such a
    // continuation whose limit is over: it goes first
    if (await this.interrupted.beforeDelivery(message)) return;
    // The plan limit is still in force: Claude would refuse it. The message waits for the interrupted task's
    // continuation ("📥 Queued"), or the line says when the limit resets instead of running a turn
    if (this.limits.limitInForce()) {
      if (await this.interrupted.queue(message)) return;
      await this.chat.say(
        this.i18n.t('worker.notDeliveredLimit', { limit: this.limits.limitMessage() })
      );
      return;
    }
    let text = await this.incoming.buildPrompt(message, this.statusLine());
    if (!text) {
      await this.chat.say(this.i18n.t('worker.emptyMessage'));
      return;
    }
    if (state.viewing) {
      text = this.agents.forShownAgent(text);
      await this.chat.say(
        this.i18n.t('worker.forSubagent', {
          name:
            state.agents.get(state.viewing.taskId)?.description ??
            this.i18n.t('worker.subagentGenitive'),
        })
      );
    }
    state.turnPurpose = text;
    const trigger = triggerOf([message]);
    void this.chatLog.append('owner', text, { kind: trigger });
    await this.send(await this.withNotes(text, trigger), trigger, message, receivedAt);
  }

  /**
   * The task a plan limit interrupted continues (lanes/worker/turns/InterruptedTask): one turn, the note to continue
   * first and the owner's messages sent while the limit lasted after it, in their order. `interrupted` false: no task
   * was interrupted, the turn is only the messages the limit refused (the first of them never reached Claude here).
   */
  public async continueAfterLimit(
    queue: QueuedMessage[],
    interrupted = true,
    prompt?: string
  ): Promise<void> {
    await this.settings.syncBeforeTurn();
    const messages: string[] = [];
    const delivered: QueuedMessage[] = [];
    for (const message of queue) {
      const text = await this.incoming.buildPrompt(message, this.statusLine());
      if (!text) continue;
      delivered.push(message);
      void this.chatLog.append('owner', text, { kind: triggerOf([message]) });
      messages.push(text);
    }
    if (!interrupted && !messages.length) {
      this.logger.info('nothing of the refused messages to send');
      return;
    }
    const queued = messages.map(
      (item, i) => `[Queued message ${i + 1} of ${messages.length}]\n${item}`
    );
    // The notifications are Claude Code's, not the owner's: never in the chat log as the owner's message
    const text = prompt
      ? [CONTINUE_BACKGROUND_NOTE, prompt, ...queued].join('\n\n')
      : messages.length
        ? [interrupted ? CONTINUE_WITH_MESSAGES_NOTE : REFUSED_MESSAGES_NOTE, ...queued].join(
            '\n\n'
          )
        : CONTINUE_NOTE;
    this.state.turnPurpose = text;
    const trigger = triggerOf(delivered);
    await this.send(await this.withNotes(text, trigger), trigger, {}, Date.now());
  }

  /** The status line of a message being prepared (a voice message's transcription): sent once, then edited. */
  private statusLine(): (text: string) => Promise<void> {
    let status: { message_id: number } | null = null;
    return async (text: string): Promise<void> => {
      if (status) await this.chat.edit(status.message_id, text);
      else status = await this.chat.call<{ message_id: number }>('sendMessage', { text });
    };
  }

  /**
   * The owner's text with what Claude is told along: the chat language, the worker's notes, the fast lane's exchanges
   * since the previous turn, unseen on-call reports, the voice reply note.
   */
  private async withNotes(owner: string, trigger: VoiceTrigger): Promise<string> {
    const { state } = this;
    // The chat language on every message (not in the chat log): Claude follows /language, not the language the owner
    // writes in or earlier turns of a resumed session used
    let text = `${owner}\n\n${chatLanguageNote(this.i18n.current)}`;
    this.activity.scheduleProgress();
    const notes = [
      ...(state.languageNote ? [state.languageNote] : []),
      ...state.notesForClaude.splice(0),
    ];
    state.languageNote = null;
    if (notes.length) text = `${notes.join('\n')}\n\n${text}`;
    // What the owner and the fast lane said since the previous turn (two-way sync)
    const laneNote = await this.bestEffort.run(
      { reason: 'fast lane note', service: 'S3', operation: 'getObject' },
      () => this.activity.fastLaneNote()
    );
    if (laneNote) text = `${laneNote}\n\n${text}`;
    const oncall = await this.bestEffort.run(
      { reason: 'on-call reports', service: 'GitHub', operation: 'runs' },
      () => this.oncall.note()
    );
    if (oncall) text = `${oncall}\n\n${text}`;
    if (this.voiceKey && voiceReplyWanted(this.voice.voiceMode(), trigger)) {
      text = `${text}\n\n${voiceNote(this.i18n.profile.englishName)}`;
    }
    return text;
  }

  /**
   * The owner's prepared text into the session: a new turn of the owner's; while Claude only takes note of a worker
   * note, that turn; while Claude works, read at its next step, with the running commands moved to the background. What
   * the answer is for (`trigger`) goes with the message, at the moment it is sent.
   */
  private async send(
    text: string,
    trigger: VoiceTrigger,
    message: QueuedMessage,
    receivedAt: number
  ): Promise<void> {
    const { state } = this;
    // Blocking commands in the foreground go to the background (Ctrl+B), so the turn reaches its next step at once
    let moved = false;
    if (state.turn && !state.turn.quiet && state.session && state.foregroundToolIds.size) {
      const session = state.session;
      moved =
        (await this.bestEffort.run(
          {
            reason: 'running commands to the background',
            service: 'Claude',
            operation: 'backgroundTasks',
          },
          async () => Boolean(await session.backgroundTasks())
        )) ?? false;
    }
    // Read after the wait: the turn may have ended meanwhile, and the message then starts its own
    const { turn } = state;
    if (turn?.quiet && state.session) {
      // Claude is only taking note of a worker note: this message joins that turn, which from now on answers it
      state.lastPrompt = text;
      state.deliveredMidTurn = true;
      this.logTiming(message, receivedAt, 'turn');
      this.triggers.sent(this.input.send(text, 'next'), trigger);
      this.turns.claimQuietTurn();
    } else if (turn && state.session) {
      state.deliveredMidTurn = true;
      // The turn serves the owner's task from now on (a plan limit that refuses it continues it)
      turn.owner = true;
      // 'next': read at the turn's next step without cutting off what the model is writing now
      this.logTiming(message, receivedAt, 'mid-turn');
      const uuid = this.input.send(
        `[New message from the owner while you were working.${
          moved
            ? ' Your running commands were moved to the background and keep running; you get a notification when they finish.'
            : ''
        } Read this first and then decide what to do with the previous task.]\n\n${text}`,
        'next'
      );
      this.triggers.sent(uuid, trigger);
      await this.chat.say(
        this.i18n.t(moved ? 'worker.deliveredMovedToBackground' : 'worker.delivered')
      );
    } else {
      state.lastPrompt = text;
      this.logTiming(message, receivedAt, 'turn');
      this.triggers.sent(this.input.send(text), trigger);
      this.turns.ensureTurn({ owner: true });
    }
  }

  /**
   * The chat language changed in the running session (a control message, the worker's own /language): Claude is told
   * at once, not with the next owner message, so a turn no owner message starts (the rest of a running turn, a
   * background task's or a subagent's notification) answers in the new language too. During a turn it is read at the
   * next step; otherwise it is a quiet turn (its reply is not posted). Before the session starts, the first owner
   * message carries it.
   */
  public deliverLanguageNote(): void {
    const { state } = this;
    const note = state.languageNote;
    if (!note || !state.session) return;
    state.languageNote = null;
    if (state.turn) {
      // A turn cut off by it ends like one cut off by an owner message: not an error to report
      state.deliveredMidTurn = true;
      this.triggers.sent(this.input.send(note, 'next'), null);
      return;
    }
    this.input.send(`${note}\n\n${QUIET_NOTE}`);
    this.turns.ensureTurn({ quiet: true });
  }

  /** A text (or voice) message from the owner while a question / plan / prompt waits: it is the answer. */
  public async answerPending(message: QueuedMessage): Promise<void> {
    this.interactions.answerText(await this.incoming.spokenText(message));
    this.activity.scheduleProgress();
  }

  /** `🔁 Retry` under an API error: the same message to Claude again, once. */
  public async onRetryButton(messageId: number, id: string): Promise<void> {
    const { state } = this;
    const prompt = state.retryPrompts.get(id);
    await this.chat.editButtons(messageId);
    if (!prompt) {
      await this.chat.say(this.i18n.t('worker.retryStale'));
      return;
    }
    state.retryPrompts.delete(id);
    if (this.limits.limitInForce()) {
      await this.chat.say(this.limits.limitMessage());
      return;
    }
    if (state.turn) {
      this.triggers.sent(this.input.send(prompt.text, 'next'), prompt.trigger);
    } else {
      state.lastPrompt = prompt.text;
      this.triggers.sent(this.input.send(prompt.text), prompt.trigger);
      this.turns.ensureTurn({ owner: true });
    }
  }

  /** `/stop` (or a message with `interrupt`, the fast lane's stop_worker): the current turn ends at once. */
  public async stopTurn(message: QueuedMessage): Promise<void> {
    const why =
      message.interrupt && message.reason
        ? ` (${String(message.reason).slice(0, STOP_REASON_MAX)})`
        : '';
    const session = this.state.session;
    if (!this.state.turn || !session) {
      await this.chat.say(this.i18n.t('worker.nothingRunning', { why }));
      return;
    }
    this.logger.info(`turn interrupted by the owner${why}`);
    this.state.stoppedByOwner = true;
    await this.bestEffort.run(
      { reason: 'interrupt', service: 'Claude', operation: 'interrupt' },
      () => session.interrupt()
    );
    void this.chatLog.append('owner', `/stop${why}`, { kind: 'text' });
    await this.chat.say(this.i18n.t('worker.turnStopped', { why }));
  }

  /** `/compact` of this session: its result (context before → after) is reported instead of an answer. */
  public async compact(instructions?: string): Promise<void> {
    const session = this.state.session;
    if (this.state.turn || !session) {
      await this.chat.say(this.i18n.t('worker.compactAfterTurn'));
      return;
    }
    const before = await this.settings.contextUsage();
    this.state.compacting = { before };
    this.input.send(`/compact${instructions ? ` ${instructions.trim()}` : ''}`);
    this.turns.ensureTurn();
  }

  /**
   * dev-bot's idle watchdog: the worker is still up long after its last answer with no turn running, i.e.
   * background tasks keep the idle timer from firing. Claude gets the list and stops only the orphaned ones. Ignored
   * when outdated (an answer since), during a turn, or with no background task.
   */
  public handleIdleWatchdog(message: QueuedMessage): void {
    const { state } = this;
    // Under the plan limit Claude would only be refused: the worker sleeps after the idle time instead
    if (this.limits.limitInForce()) {
      this.logger.info('idle watchdog ignored: the plan limit is in force');
      return;
    }
    if (message.lastAnswerAt !== state.lastAnswerAt || state.turn || !state.backgroundTasks.size) {
      this.logger.info(
        `idle watchdog ignored: answer ${message.lastAnswerAt} vs ${state.lastAnswerAt}, turn ${Boolean(state.turn)}, background ${state.backgroundTasks.size}`
      );
      return;
    }
    const tasks = Array.from(state.backgroundTasks.entries())
      .map(
        ([id, task], i) =>
          `${i + 1}. ${task.type} · ${task.description || '(no description)'} · running ${elapsedText(task.since)} (task id ${id})`
      )
      .join('\n');
    this.input.send(
      `[Idle watchdog (dev-bot): your last answer was ${message.minutes} min ago and no turn is running, but the worker cannot go idle: these background tasks are still running:\n${tasks}\nStop only the orphaned ones, the tasks nobody waits for any more (a forgotten sleep / watch / server, a check whose result you already reported), with TaskStop; keep the ones you deliberately wait for. Then answer in one or two lines: what you stopped, what you kept and why. The owner already got the bot's warning; with no background task left, the idle timer stops the worker.]`
    );
    this.turns.ensureTurn();
  }
}
