import { inject, injectable } from '../../../di/decorators';
import { Translator } from '../../../i18n/Translator';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { FailureReporter } from '../../../core/FailureReporter';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { DEFAULT_MODE, MODES } from '../../../constants/chat';
import { WORKER } from '../../../constants/worker';
import { ChatLog } from '../../../services/chat/ChatLog';
import { FinalAnswers } from '../../../services/chat/FinalAnswers';
import { Interactions } from '../../../services/chat/Interactions';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import { VoiceReplies } from '../../../services/voice/VoiceReplies';
import { VoiceTriggers } from '../../../services/voice/VoiceTriggers';
import { TTS_MAX_CHARS, VoiceService } from '../../../services/VoiceService';
import { compactResultText, type CompactResult } from '../../../utils/claude/CompactText';
import { ownerReason } from '../../../utils/OwnerErrorText';
import type { ContextUsage } from '../../../types/settings';
import type { EditOptions, InlineKeyboard } from '../../../types/telegram';
import {
  answeredMessages,
  apiErrorKind,
  type AnsweringResult,
} from '../../../utils/claude/ClaudeMessages';
import { LIMIT_TEXT_RE } from '../../../utils/claude/ClaudeLimits';
import { voiceReplyWanted, type VoiceTrigger } from '../../../utils/voice/VoiceMode';
import { callbackData } from '../../../utils/telegram/TelegramFormat';
import { AgentsView } from '../background/AgentsView';
import { InterruptedTask, type ContinuationLine } from './InterruptedTask';
import { RateLimits } from './RateLimits';
import { TurnSteps, type StepCall } from './TurnSteps';
import { SessionPersistence } from '../session/SessionPersistence';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerChat } from '../chat/WorkerChat';
import { WorkerSettings } from '../settings/WorkerSettings';
import { WorkerState, type TurnState } from '../session/WorkerState';

/** The end of a turn as the SDK reports it (`result`). */
export interface TurnResult extends AnsweringResult {
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  errors?: string[];
}

const MS_PER_SECOND = 1000;

/** The buttons of an edit: named every time (Telegram drops the ones an edit leaves out). */
const withButtons = (replyMarkup: InlineKeyboard | undefined): EditOptions =>
  replyMarkup ? { replyMarkup } : {};

/**
 * The turns of the session in the chat: "⏳ Working…" when one starts, edited with its steps (at most every few
 * seconds), and at its end the final status, the answer (with the mode label outside the default mode, a retry button
 * for a transient API error, the limit message when the plan refused it), the voice reply, the outbox files and a
 * save of the session. "🔍 Details" (TurnSteps) stands under the status from the first step on: every edit names it again.
 */
@injectable()
export class TurnTracker {
  private readonly logger: Logger;
  private readonly voiceKey: boolean;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(WorkerChat) private readonly chat: WorkerChat,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(InterruptedTask) private readonly interrupted: InterruptedTask,
    @inject(TurnSteps) private readonly steps: TurnSteps,
    @inject(AgentsView) private readonly agents: AgentsView,
    @inject(SessionPersistence) private readonly persistence: SessionPersistence,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(VoiceReplies) private readonly voiceReplies: VoiceReplies,
    @inject(VoiceTriggers) private readonly triggers: VoiceTriggers,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(ChatLog) private readonly chatLog: ChatLog,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(FinalAnswers) private readonly answers: FinalAnswers,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('TurnTracker');
    this.voiceKey = Boolean(config.string('GOOGLE_TTS_API_KEY'));
  }

  /**
   * Start tracking a turn (a message from the owner, or a turn Claude starts for a finished background task). `quiet`:
   * a turn that only gives Claude a worker note, with no "⏳ Working…" and no answer in the chat; `owner`: the owner's
   * task (a plan limit that refuses it continues it after the reset).
   */
  public ensureTurn({
    quiet = false,
    owner = false,
  }: { quiet?: boolean; owner?: boolean } = {}): TurnState {
    if (this.state.turn) {
      if (owner) this.state.turn.owner = true;
      return this.state.turn;
    }
    const current: TurnState = {
      progress: null,
      started: Date.now(),
      steps: 0,
      lastEdit: 0,
      quiet,
      owner,
    };
    this.state.turn = current;
    this.state.currentStep = null;
    this.activity.publishActivity(true);
    this.activity.scheduleProgress();
    if (!quiet) this.sendProgress(current);
    return current;
  }

  /** An owner message joins a quiet turn: from now on it is shown and answers like any other. */
  public claimQuietTurn(): void {
    const current = this.state.turn;
    if (!current?.quiet) return;
    current.quiet = false;
    current.owner = true;
    this.steps.onClaimed(current);
    this.sendProgress(current);
  }

  /** "⏳ Working…" of the turn. */
  private sendProgress(current: TurnState): void {
    // Kept as a promise: a fast turn can end before Telegram has returned the message to edit
    current.progressSent = this.bestEffort
      .run({ reason: 'turn progress message', service: 'Telegram', operation: 'sendMessage' }, () =>
        this.chat.call<{ message_id: number }>('sendMessage', {
          text: this.i18n.t('worker.working'),
        })
      )
      .then((progress) => {
        current.progress = progress ?? null;
        return current.progress;
      });
  }

  /** A tool call of the turn: one more step, shown at most every few seconds; `call`: what its details keep. */
  public onToolUse(what: string, call?: StepCall): void {
    const current = this.ensureTurn();
    current.steps++;
    if (call) this.steps.onToolUse(current, call);
    this.state.currentStep = what;
    this.activity.scheduleProgress();
    const now = Date.now();
    if (!current.progress || now - current.lastEdit < WORKER.PROGRESS_EDIT_INTERVAL_MS) return;
    current.lastEdit = now;
    const count = this.state.backgroundTasks.size;
    this.redrawProgress(
      current,
      'turn progress step',
      this.i18n.t('worker.workingStep', {
        step: current.steps,
        what,
        background: count ? this.i18n.t('worker.workingBackground', { count }) : '',
      })
    );
  }

  /** The result of a tool call of the main turn, for the step's details. */
  public onToolResult(toolUseId: string, content: unknown, isError: boolean): void {
    this.steps.onToolResult(toolUseId, content, isError);
  }

  /** The session ended unexpectedly, and its turn with it. */
  public onSessionLost(): void {
    this.state.turn = null;
    this.steps.onSessionLost();
  }

  /** Something waits for the owner: "⏳ Working…" of the running turn points at the question. */
  public showWaiting(): void {
    const current = this.state.turn;
    if (current)
      this.redrawProgress(
        current,
        'turn progress: waiting',
        this.i18n.t('worker.waitingForAnswer')
      );
  }

  /**
   * Redraw "⏳ Working…" of the turn: one edit after another, only the newest one still waiting, none once the turn
   * ended, and a retry of one given up then (Telegram slow or failing: a late step edit must never land on the final
   * status, which the turn's end edits in only after these). A redraw: skipped while Telegram asks to wait (the next
   * one or the turn's end shows the newest).
   */
  private redrawProgress(current: TurnState, reason: string, text: string): void {
    const progress = current.progress;
    if (!progress) return;
    const asked = (current.redrawsAsked ?? 0) + 1;
    current.redrawsAsked = asked;
    const stillWanted = (): boolean => !current.finished && current.redrawsAsked === asked;
    const send = async (): Promise<void> => {
      if (!stillWanted()) return;
      await this.bestEffort.run({ reason, service: 'Telegram', operation: 'editMessageText' }, () =>
        this.chat.edit(progress.message_id, text, {
          redraw: true,
          stillWanted,
          ...withButtons(this.steps.keyboard(current)),
        })
      );
    };
    // Nothing on its way: it goes at once; otherwise after the one Telegram has not answered yet
    const queued = current.redraws ? current.redraws.then(send) : send();
    current.redraws = queued;
    void queued.then(() => {
      if (current.redraws === queued) current.redraws = undefined;
    });
  }

  /** Edit "⏳ Working…" (best effort: the answer itself follows); `details`: the turn's "🔍 Details", if any. */
  private async editProgress(
    messageId: number,
    text: string,
    details: InlineKeyboard | undefined
  ): Promise<void> {
    await this.bestEffort.run(
      { reason: 'turn status', service: 'Telegram', operation: 'editMessageText' },
      () => this.chat.edit(messageId, text, withButtons(details))
    );
  }

  /**
   * "⏳ Working…" of a turn the plan limit refused goes: the limit's line says it all. Kept (as the status line) only
   * when Telegram refuses the deletion.
   */
  private async dropProgress(
    messageId: number,
    details: Promise<InlineKeyboard | undefined>
  ): Promise<void> {
    const deleted = await this.bestEffort.run(
      { reason: 'progress of a refused turn', service: 'Telegram', operation: 'deleteMessage' },
      () => this.chat.call<boolean>('deleteMessage', { message_id: messageId })
    );
    if (!deleted)
      await this.editProgress(messageId, this.i18n.t('worker.turnLimited'), await details);
  }

  /** The answer went out (or the turn ended with nothing to say). */
  private answered(): void {
    this.state.lastAnswerAt = new Date().toISOString();
    this.activity.publishActivity(false);
  }

  private async saveAfterAnswer(): Promise<void> {
    await this.bestEffort.run(
      { reason: 'session save after an answer', service: 'S3', operation: 'save' },
      () => this.persistence.save()
    );
  }

  /** The end of a turn (the SDK's `result`). */
  public async finishTurn(result: TurnResult): Promise<void> {
    const { state } = this;
    const current = state.turn ?? { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
    current.finished = true;
    // The last write of the steps' details starts now: the final status shows their button once they are there
    const details = this.steps.finish(current);
    state.turn = null;
    state.currentStep = null;
    this.activity.scheduleProgress();
    // What this answer is for, by the messages the turn read; a message still queued keeps its own for its answer
    const trigger = this.triggers.take(answeredMessages(result));
    // Wait for "⏳ Working…" to exist, so it is edited to the final status instead of being left behind the answer
    if (!current.progress && current.progressSent) await current.progressSent;
    state.foregroundToolIds.clear();
    const failed = result.subtype !== 'success' || Boolean(result.is_error);
    const answer = typeof result.result === 'string' ? result.result.trim() : '';
    // A turn cut off by the owner's new message ends with an internal error and no answer: not an error to report
    const superseded = failed && !answer && state.deliveredMidTurn;
    state.deliveredMidTurn = false;
    if (superseded && !state.stoppedByOwner) this.triggers.passOn(trigger);
    // A turn the owner stopped ends with the SDK's internal error (e.g. "[ede_diagnostic] result_type=user …"):
    // "⏹ The current task is stopped" already said it, so neither the error nor its text is shown (the owner, 2026-12-05)
    const stopped = failed && !answer && state.stoppedByOwner;
    state.stoppedByOwner = false;
    if (current.quiet) {
      // Claude only took note of a worker note: its reply is not the owner's answer
      this.logger.info(`quiet turn ended: ${result.subtype}`, {
        answer: answer.slice(0, WORKER.ERROR_SHORT),
      });
      this.activity.publishActivity(false);
      await this.saveAfterAnswer();
      return;
    }
    const seconds = Math.round((Date.now() - current.started) / MS_PER_SECOND);
    const refusal = `${answer} ${(result.errors ?? []).join(' ')}`;
    const limited =
      failed &&
      !superseded &&
      !stopped &&
      (this.limits.limitInForce() || LIMIT_TEXT_RE.test(refusal));
    // The limit's line is the turn's only line (no "⛔ … in 0 s, steps: 0" above it), said once per limit
    const announceLimit = limited && this.limits.onRefusedTurn(refusal);
    // The background task notifications this turn was for (Claude's own turn); the next turn's start afresh
    const notifications = state.turnNotifications.splice(0);
    // The task continues by itself after the reset: its line says when, with "✖️ Don't continue". The owner's turn, or
    // one Claude started itself (a background task's result: its notifications go to Claude again then); never a
    // compaction. Claude's own turn refused again by the same limit joins the continuation without a line
    const begun: ContinuationLine | null =
      limited && !state.compacting
        ? await this.interrupted.onRefusedTurn(
            current.steps,
            current.owner ? {} : { background: true, prompt: notifications.join('\n') || undefined }
          )
        : null;
    const continuation = current.owner || announceLimit ? begun : null;
    const background = state.backgroundTasks.size;
    // A step edit Telegram has not answered yet lands first: the final status is always the last edit (seen live,
    // 2026-12-07: a slow step edit landed after it and the turn stayed at "⏳ Working… step 1")
    if (current.redraws) await current.redraws;
    if (current.progress && limited) {
      await this.dropProgress(current.progress.message_id, details);
    } else if (current.progress) {
      const status = this.i18n.t(
        superseded
          ? 'worker.turnSuperseded'
          : stopped
            ? 'worker.turnStoppedStatus'
            : failed
              ? 'worker.turnFailed'
              : 'worker.turnDone'
      );
      await this.editProgress(
        current.progress.message_id,
        this.i18n.t('worker.turnSummary', {
          status,
          seconds,
          steps: current.steps,
          background: background
            ? this.i18n.t('worker.turnSummaryBackground', { count: background })
            : '',
        }),
        await details
      );
    }
    if (superseded) {
      this.logger.info(`turn superseded: ${result.subtype} ${(result.errors ?? []).join(' ')}`);
      return;
    }
    if (stopped) {
      this.logger.info(
        `turn stopped by the owner: ${result.subtype} ${(result.errors ?? []).join(' ')}`
      );
      this.answered();
      await this.chat.flushOutbox();
      await this.saveAfterAnswer();
      return;
    }
    if (state.compacting) {
      await this.chat.say(await this.compactReport(result));
      this.answered();
      return;
    }
    const voiced = this.voice.splitVoiceBlock(answer);
    // The owner has just watched a subagent finish in its view: its final message is already in the chat
    const text = this.agents.notAgainAfterView(voiced.text);
    const spoken = voiced.spoken;
    if (!text && voiced.text && !failed) {
      this.answered();
      await this.chat.flushOutbox();
      await this.saveAfterAnswer();
      return;
    }
    if (state.viewing && text && !failed) {
      // A subagent is shown: the main agent's answer waits for the switch back (like Claude Code's agent view)
      state.heldAnswers.push(text);
      await this.chat.say(this.i18n.t('worker.mainAgentAnswered'));
      this.answered();
      await this.chat.flushOutbox();
      await this.saveAfterAnswer();
      return;
    }
    // Outside the default mode every answer says which mode Claude is in
    const mode = this.settings.currentMode();
    const label = mode === DEFAULT_MODE ? '' : `${MODES[mode].emoji} ${mode}\n`;
    // A successful turn with nothing to say (e.g. Claude only took note of background tasks that ended) posts nothing
    const errors = result.errors ?? [];
    const raw = text || errors.join('\n');
    // A Claude API failure Claude Code gave up on: plain words and a retry button if transient. The SDK's error text
    // itself (e.g. "[ede_diagnostic] …") stays in the log, never in the chat (the owner, 2026-12-05)
    const apiError = failed && !limited ? apiErrorKind(this.i18n, raw) : null;
    const message = limited
      ? continuation
        ? continuation.text
        : announceLimit
          ? this.limits.limitMessage()
          : ''
      : apiError
        ? apiError.text
        : text ||
          (failed
            ? this.i18n.t('worker.turnIncomplete', {
                reason: ownerReason(this.i18n, errors.length ? errors : result.subtype),
              })
            : '');
    if (limited)
      this.logger.warn(
        `turn refused by the plan limit${announceLimit || continuation ? '' : ' (again, not repeated in the chat)'}: ${answer.slice(0, WORKER.ERROR_SHORT)}`
      );
    else if (failed)
      this.logger.warn(`turn failed: ${result.subtype}`, {
        errors,
        answer: answer.slice(0, WORKER.ERROR_MEDIUM),
      });
    let answerMessageId: number | null = null;
    // Telegram unavailable through the retries: the answer is kept and sent once it answers again
    if (apiError?.retry && state.lastPrompt) {
      const id = this.interactions.newPendingId();
      state.retryPrompts.set(id, { text: state.lastPrompt, trigger });
      await this.answers.deliver(`${label}${message}`, () =>
        this.chat.call('sendMessage', {
          text: `${label}${message}`,
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: this.i18n.t('worker.retryButton'),
                  callback_data: callbackData('retry', id),
                },
              ],
            ],
          },
        })
      );
    } else if (continuation) {
      await this.answers.deliver(`${label}${message}`, () =>
        this.chat.call('sendMessage', {
          text: `${label}${message}`,
          ...(continuation.keyboard ? { reply_markup: continuation.keyboard } : {}),
        })
      );
    } else if (message) {
      const sent = await this.answers.deliver(`${label}${message}`, () =>
        this.chat.say(`${label}${message}`)
      );
      answerMessageId = sent?.message_id ?? null;
    }
    if (message) void this.chatLog.append('worker', message);
    this.pinned.scheduleUpdate();
    this.answered();
    if (text && !failed) this.replyByVoice(text, spoken, answerMessageId, trigger);
    await this.chat.flushOutbox();
    try {
      await this.persistence.save();
    } catch (error) {
      this.logger.error('save failed', { error });
      this.failures.reported({
        what: 'failure.saveContext',
        service: 'S3',
        operation: 'save',
        error,
      });
      await this.chat.say(this.i18n.t('worker.contextNotSaved'));
    }
  }

  /** The answer to `/compact`: context before → after. */
  private async compactReport(result: TurnResult): Promise<string> {
    const before = this.state.compacting?.before;
    this.state.compacting = null;
    const after = await this.settings.contextUsage();
    if (result.subtype !== 'success' || result.is_error)
      this.logger.warn(`compact failed: ${result.subtype}`, { errors: result.errors ?? [] });
    return compactResultText(
      this.i18n,
      result as CompactResult,
      before as ContextUsage | null,
      after
    );
  }

  /**
   * After the text answer: the voice message, when the voice mode of this moment wants one, made in the background
   * (the owner's next message never waits for it) and sent as a reply to the text answer.
   */
  private replyByVoice(
    text: string,
    spoken: string | null,
    replyTo: number | null,
    trigger: VoiceTrigger | null
  ): void {
    // The mode of this moment: switched while Claude worked, it still counts
    if (!this.voiceKey || !voiceReplyWanted(this.voice.voiceMode(), trigger)) return;
    const speech = (spoken ?? this.voice.speakable(text)).slice(0, TTS_MAX_CHARS * 2);
    void this.voiceReplies.enqueue(speech, replyTo);
  }
}
