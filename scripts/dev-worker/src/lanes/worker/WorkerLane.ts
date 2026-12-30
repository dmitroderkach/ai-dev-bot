import { inject, injectable } from '../../di/decorators';
import { QueueClient } from '../../clients/aws/QueueClient';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import { FailureReporter } from '../../core/FailureReporter';
import { LoggerFactory } from '../../core/LoggerFactory';
import type { Logger } from '../../core/Logger';
import { TelegramOutage } from '../../core/TelegramOutage';
import { DEFAULT_MODE, MODES } from '../../constants/chat';
import { PROJECTS } from '../../constants/projects';
import { WORKER } from '../../constants/worker';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/chat/Chat';
import { Interactions } from '../../services/chat/Interactions';
import { PendingWork } from '../../services/chat/PendingWork';
import { PinnedStatus } from '../../services/chat/PinnedStatus';
import { BUDGET_PULL_MS, GeminiSpeechBudget } from '../../services/voice/GeminiSpeechBudget';
import { VoiceSettings } from '../../services/voice/VoiceSettings';
import { claudeUser } from '../../utils/Isolation';
import { PROGRESS_HEARTBEAT_MS } from '../../utils/state/ProgressRecord';
import { BackgroundTasks } from './background/BackgroundTasks';
import { ClaudeSessionRunner } from './session/ClaudeSessionRunner';
import { GitHubBroker } from './isolation/GitHubBroker';
import { ServerHold } from './session/ServerHold';
import { IsolationRunner } from './isolation/IsolationRunner';
import { MessageDelivery, type QueuedMessage } from './session/MessageDelivery';
import { InterruptedTask } from './turns/InterruptedTask';
import { RateLimits } from './turns/RateLimits';
import { TurnTracker } from './turns/TurnTracker';
import { SessionPersistence } from './session/SessionPersistence';
import { WorkerActivity } from './WorkerActivity';
import { WorkerCommands } from './chat/WorkerCommands';
import { SideProjects } from './session/SideProjects';
import { WorkerPaths } from './session/WorkerPaths';
import { WorkerSettings } from './settings/WorkerSettings';
import { WorkerState } from './session/WorkerState';
import { WorkerStatus } from './chat/WorkerStatus';
import { ownerReason } from '../../utils/OwnerErrorText';
import { telegramUnavailable } from '../../utils/telegram/TelegramErrors';

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1000;

/** A bounded wait (the stop's last writes must not keep the process up). */
const within = (ms: number, work: Promise<unknown>): Promise<unknown> =>
  Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms))]);

/**
 * The worker run (docs/DEV_WORKER.md): the restore, the "ready" line, the restore offer of unfinished background tasks,
 * the session kept running, and the loop over the SQS FIFO queue (dev-bot and the fast lane fill it), one boundary per
 * message. Stops by itself after IDLE_TIMEOUT_SECONDS without activity (no turn and no background task), on SIGTERM
 * (`/down`, ECS StopTask) and after repeated session crashes: every stop saves the session and is reported in the chat,
 * and ends with exit code 0 (or REPORTED_EXIT_CODE for a failed start, which dev-bot does not report again).
 *
 * Env: QUEUE_URL, UP_AT (unix seconds of /up), IDLE_TIMEOUT_SECONDS; LIMITS_CHECK_MS and PERIODIC_SAVE_MS (the
 * integration tests shorten them).
 */
@injectable()
export class WorkerLane {
  private readonly logger: Logger;
  private readonly queueUrl: string;
  private readonly idleMs: number;
  private readonly limitsCheckMs: number;
  private readonly periodicSaveMs: number;
  private readonly upAt: number;
  /** When this process started (unix seconds): a /down sent before it was meant for an earlier one. */
  private readonly startedAt = Math.floor(Date.now() / MS_PER_SECOND);

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(Chat) private readonly chat: Chat,
    @inject(QueueClient) private readonly queue: QueueClient,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(WorkerStatus) private readonly status: WorkerStatus,
    @inject(WorkerCommands) private readonly commands: WorkerCommands,
    @inject(MessageDelivery) private readonly delivery: MessageDelivery,
    @inject(SessionPersistence) private readonly persistence: SessionPersistence,
    @inject(SideProjects) private readonly projects: SideProjects,
    @inject(ClaudeSessionRunner) private readonly session: ClaudeSessionRunner,
    @inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(InterruptedTask) private readonly interrupted: InterruptedTask,
    @inject(TurnTracker) private readonly turns: TurnTracker,
    @inject(GitHubBroker) private readonly broker: GitHubBroker,
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(GeminiSpeechBudget) private readonly speechBudget: GeminiSpeechBudget,
    @inject(VoiceSettings) private readonly voiceSettings: VoiceSettings,
    @inject(PendingWork) private readonly pendingVoices: PendingWork,
    @inject(FailureReporter) private readonly failures: FailureReporter,
    @inject(TelegramOutage) private readonly outage: TelegramOutage,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(ServerHold) private readonly hold: ServerHold,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('WorkerLane');
    this.queueUrl = config.string('QUEUE_URL', '');
    this.idleMs =
      config.number('IDLE_TIMEOUT_SECONDS', WORKER.IDLE_TIMEOUT_SECONDS) * MS_PER_SECOND;
    this.limitsCheckMs = config.number('LIMITS_CHECK_MS', WORKER.LIMITS_CHECK_MS);
    this.periodicSaveMs = config.number('PERIODIC_SAVE_MS', WORKER.PERIODIC_SAVE_MS);
    this.upAt = config.number('UP_AT', 0);
  }

  /** The services' hooks into each other, set once before the run. */
  private wire(): void {
    this.pinned.configure(this.status);
    this.commands.configure();
    this.state.onStop(() => void this.stop());
    // The task a plan limit interrupted continues as an owner's turn (with the messages queued meanwhile)
    this.interrupted.onResume = (queue, interrupted, prompt) =>
      this.delivery.continueAfterLimit(queue, interrupted, prompt);
    // A voice setting changed by the owner (/voice): meta.json, settings.json, the status and a save
    this.voiceSettings.persist = (patch) => {
      this.state.patchMeta({ ...patch });
      this.pinned.scheduleUpdate();
      void this.settings.mirrorSettings();
      void this.bestEffort.run(
        { reason: 'session save after a voice setting', service: 'S3', operation: 'save' },
        () => this.persistence.save()
      );
    };
    this.speechBudget.onUsageChanged = () => this.pinned.scheduleUpdate();
    // Something waits for the owner: the progress record says so (the fast lane leaves the text answer to the
    // worker) and "⏳ Working…" points at the question
    this.interactions.onWaiting = () => {
      this.activity.scheduleProgress();
      this.turns.showWaiting();
    };
  }

  /** The whole run. */
  public async run(): Promise<void> {
    this.wire();
    const { state } = this;
    // Being started: the progress record and the pinned status say so at once (the restore takes a while). The record
    // is written before the restore reads memory and plans: from then on the fast lane hands their changes over
    await within(WORKER.STARTING_RECORD_WAIT_MS, this.activity.writeProgressNow());
    // Heartbeat from the first step on: a starting / running record older than its stale bound means a failed start
    // or a crashed or killed worker, never a slow but live one
    setInterval(() => {
      if (!state.stopping)
        void this.activity.uploadProgress(this.activity.currentProgress(), { force: true });
    }, PROGRESS_HEARTBEAT_MS).unref();
    // The chat language before the first line in the chat (the other settings are read after the restore)
    await this.settings.loadLanguage();
    void this.pinned.update();
    let restored: { workspace: boolean };
    try {
      if (claudeUser()) this.broker.start();
      await this.session.startProxy();
      restored = await this.persistence.restore();
    } catch (error) {
      this.logger.error('startup failed', { error });
      await this.bestEffort.run(
        { reason: 'start failure notice', service: 'Telegram', operation: 'sendMessage' },
        () =>
          this.chat.say(
            this.i18n.t('worker.startFailed', { reason: ownerReason(this.i18n, error) })
          )
      );
      process.exit(WORKER.REPORTED_EXIT_CODE);
    }
    if (state.stopReason) return this.stop();
    await this.settings.loadSettingsFile();
    state.workerState = 'running';
    await this.sayReady(restored.workspace);
    void this.projects.afterStart();
    // A task a plan limit interrupted in an earlier run: its limit, and this run continues it after the reset
    await this.bestEffort.run(
      { reason: 'limit continuation', service: 'S3', operation: 'getObject' },
      () => this.interrupted.load()
    );
    // The pinned status at the top of the chat (sent and pinned on the first run)
    this.pinned.scheduleUpdate();
    // Background tasks the previous run left unfinished (read before this run records its own)
    const unfinished =
      (await this.bestEffort.run(
        { reason: 'background records of the last run', service: 'S3', operation: 'listObjects' },
        () => this.background.saved()
      )) ?? [];
    if (unfinished.length)
      await this.background.offerRestore(
        unfinished,
        unfinished.map((record) => record.taskId ?? '')
      );
    state.lastActivity = Date.now();
    // The ready message counts as an answer for the watchdog
    state.lastAnswerAt = new Date().toISOString();
    this.activity.publishActivity(false);
    void this.activity.writeProgressNow();
    void this.session.keepSession();
    setInterval(() => this.checkLimits(), this.limitsCheckMs).unref();
    // Google's figure of the Gemini speech budget (Pub/Sub), now and regularly
    void this.pullSpeechBudget();
    setInterval(() => void this.pullSpeechBudget(), BUDGET_PULL_MS).unref();
    // A long turn is saved every few minutes too, not only after its answer
    setInterval(() => {
      if (state.turn && !state.stopping)
        void this.bestEffort.run(
          { reason: 'periodic save', service: 'S3', operation: 'save' },
          () => this.persistence.save()
        );
    }, this.periodicSaveMs).unref();
    await this.loop();
  }

  private async pullSpeechBudget(): Promise<void> {
    await this.bestEffort.run(
      { reason: 'speech budget', service: 'Google', operation: 'pubsubPull' },
      () => this.speechBudget.pullSpeechBudget()
    );
  }

  /** "🛠 The worker is ready" with the session, the branch and the mode. */
  private async sayReady(workspace: boolean): Promise<void> {
    const { state, settings } = this;
    const branch = (
      await this.isolation.claudeSh('git', ['-C', this.paths.repoDir, 'branch', '--show-current'])
    ).trim();
    const mode = settings.currentMode();
    const modeNote =
      (mode === DEFAULT_MODE
        ? ''
        : this.i18n.t('worker.readyMode', { emoji: MODES[mode].emoji, mode })) +
      (state.meta?.effort ? this.i18n.t('worker.readyEffort', { effort: state.meta.effort }) : '');
    const model = settings.modelName();
    await this.chat.say(
      (state.meta?.sessionId
        ? this.i18n.t('worker.readyRestored', {
            model,
            savedAt: new Date(String(state.meta.savedAt)).toLocaleString(this.i18n.locale, {
              timeZone: settings.ownerTimeZone(),
            }),
            branch: branch || '(detached)',
            fresh: workspace ? '' : this.i18n.t('worker.readyFreshCopy'),
          })
        : this.i18n.t('worker.readyNew', { model, branch: branch || '(detached)' })) + modeNote
    );
  }

  /**
   * The queue's messages for this run: at most once (a message that crashes the worker is not redelivered). One that
   * arrives once the worker stops is left in the queue for the next start (dev-bot starts one after the stop).
   */
  private async receive(): Promise<QueuedMessage[]> {
    const messages = await this.queue.receive(this.queueUrl, 1, WORKER.RECEIVE_WAIT_SECONDS);
    if (this.state.stopReason) {
      if (messages.length)
        this.logger.info('stopping: a message left in the queue for the next start');
      return [];
    }
    for (const message of messages) await this.queue.delete(this.queueUrl, message.receiptHandle);
    return messages.map((message) => JSON.parse(message.body) as QueuedMessage);
  }

  private async loop(): Promise<void> {
    const { state } = this;
    let skipped = 0;
    while (!state.stopReason) {
      let messages: QueuedMessage[];
      try {
        messages = await this.receive();
      } catch (error) {
        if (!state.stopReason) this.logger.warn('receive failed', { error });
        continue;
      }
      const receivedAt = Date.now();
      for (const message of messages) {
        if (state.stopReason) break;
        // dev-bot on Hetzner: a wake of a parked server (this start is the wake), a /down of this process (one sent
        // before it started was meant for an earlier one, which has stopped)
        if (message.wake) continue;
        if (message.down) {
          if ((message.date ?? 0) >= this.startedAt) state.requestStop('down');
          continue;
        }
        // Sent before this /up (left in the queue by a previous run): not meant for this session
        if ((message.date ?? 0) < this.upAt) {
          // A watchdog message of the previous run is not the owner's: skipped silently
          if (message.watchdog !== 'idle') skipped++;
          continue;
        }
        try {
          if (skipped) {
            await this.chat.say(this.i18n.t('worker.skippedBeforeUp', { count: skipped }));
            skipped = 0;
          }
          // The dev-bot's idle watchdog, not the owner: no activity of its own
          if (message.watchdog === 'idle') {
            this.delivery.handleIdleWatchdog(message);
            continue;
          }
          await this.commands.handle(message, receivedAt);
        } catch (error) {
          // One boundary per message: reported once, the worker goes on
          this.logger.error('deliver failed', { error });
          if (telegramUnavailable(error)) {
            // Telegram itself: counted for the one outage line once it answers again (no line through it now)
            await this.failures.critical({
              what: 'failure.handleMessage',
              service: 'Telegram',
              operation: 'deliver',
              error,
            });
            continue;
          }
          await this.bestEffort.run(
            { reason: 'worker error notice', service: 'Telegram', operation: 'sendMessage' },
            () =>
              this.chat.say(
                this.i18n.t('worker.workerError', { reason: ownerReason(this.i18n, error) })
              )
          );
          this.failures.reported({
            what: 'failure.handleMessage',
            service: 'Worker',
            operation: 'deliver',
            error,
          });
        }
      }
    }
  }

  /**
   * The idle limit: no turn, no background task and no activity for IDLE_TIMEOUT_SECONDS. While Claude's plan limit
   * that refused a turn lasts, only the owner counts: IDLE_TIMEOUT_SECONDS after that turn and the owner's last message
   * the worker stops, its background tasks with it (their notifications would only wake Claude to be refused again);
   * the owner's interrupted task then continues by a scheduled task (InterruptedTask, at the stop).
   */
  private checkLimits(): void {
    const { state } = this;
    if (state.stopReason) return;
    // A voice reply still being made or sent is work too, and so is a side project's upload (the stop would cut them)
    const finishing = this.pendingVoices.busy() || this.projects.busy();
    if (finishing) state.lastActivity = Date.now();
    const limitedSince = this.limits.limitedSince();
    if (limitedSince !== null && !finishing) {
      const since = Math.max(limitedSince, state.lastOwnerActivity);
      if (Date.now() - since >= this.idleMs) {
        this.logger.info('idle under the plan limit: stopping with the background tasks', {
          background: state.backgroundTasks.size,
        });
        state.requestStop('idle');
      }
      return;
    }
    const idle = !state.turn && state.backgroundTasks.size === 0;
    if (idle && Date.now() - state.lastActivity >= this.idleMs) state.requestStop('idle');
  }

  /** SIGTERM from ECS (`/down`, StopTask) or from the server's shutdown (Hetzner: the maximum run, a power-off). */
  public onSigterm(): void {
    this.logger.info('SIGTERM');
    this.state.requestStop('sigterm');
  }

  /** Stop the run: the turn interrupted, the session saved, the chat told, the process ended. */
  public async stop(): Promise<void> {
    const { state } = this;
    if (state.stopping) return;
    state.stopping = true;
    const stoppingSince = Date.now();
    this.activity.publishActivity(Boolean(state.turn));
    state.workerState = 'stopping';
    void this.activity.writeProgressNow();
    const reason = state.stopReason;
    const interrupted = Boolean(state.turn);
    // A voice reply on its way is sent before the stop
    if (!(await this.pendingVoices.settle(WORKER.STOP_VOICE_WAIT_MS)))
      this.logger.warn('a voice reply was still pending at the stop');
    const session = state.session;
    if (session) {
      // Stop the turn in progress (and the session's background tasks), then end the Claude Code process
      await within(
        WORKER.CLAUDE_STOP_GRACE_MS,
        this.bestEffort.run(
          { reason: 'interrupt at the stop', service: 'Claude', operation: 'interrupt' },
          () => session.interrupt()
        )
      );
      session.close();
    }
    let saved = true;
    try {
      await this.persistence.save();
    } catch (error) {
      saved = false;
      this.logger.error('save failed', { error });
    }
    // The owner's task a plan limit interrupted, not continued yet: a scheduled task continues it after the reset
    await this.bestEffort.run(
      { reason: 'limit continuation at the stop', service: 'S3', operation: 'putObject' },
      () => this.interrupted.scheduleAtStop()
    );
    // The session is saved: the side projects' last changes get what is left of the stop's time, within their bound
    const left = stoppingSince + PROJECTS.STOP_UNTIL_MS - Date.now();
    if (!(await this.projects.settle(Math.max(0, Math.min(PROJECTS.STOP_WAIT_MS, left)))))
      await within(WORKER.STOP_WRITE_WAIT_MS, this.projects.tellUnfinished());
    // A stop that leaves the server (all but SIGTERM: the server going away) keeps it to its billed hour on Hetzner
    const held = reason === 'sigterm' ? null : this.hold.until(Date.now());
    state.serverUntil = held === null ? null : new Date(held).toISOString();
    // The last progress record of this run: the fast lane knows the worker is gone (it routes and answers by it)
    state.workerState = 'stopped';
    // A turn still without its result: the buttons under its status must work while the worker sleeps
    const turnEnded = this.turns.onStop();
    await within(WORKER.STOP_WRITE_WAIT_MS, this.activity.writeProgressNow());
    await within(WORKER.STOP_WRITE_WAIT_MS, turnEnded);
    const context = this.i18n.t(saved ? 'worker.contextSaved' : 'worker.contextSaveFailed');
    const minutes = Math.round(this.idleMs / MS_PER_MINUTE);
    // Sent as the process ends; "⚪ Worker stopped" comes from the bot on the task's STOPPED event
    const shuttingDown = this.i18n.t('worker.fallingAsleep', { context });
    const text = {
      idle: this.i18n.t('worker.fallingAsleepIdle', { text: shuttingDown, minutes }),
      sigterm: interrupted
        ? this.i18n.t('worker.fallingAsleepInterrupted', { text: shuttingDown })
        : shuttingDown,
      crash: shuttingDown,
      down: interrupted
        ? this.i18n.t('worker.fallingAsleepInterrupted', { text: shuttingDown })
        : shuttingDown,
    }[reason ?? 'sigterm'];
    const serverNote =
      held === null
        ? ''
        : this.i18n.t('worker.serverStays', {
            time: new Date(held).toLocaleTimeString(this.i18n.locale, {
              timeZone: this.settings.ownerTimeZone(),
              hour: '2-digit',
              minute: '2-digit',
            }),
          });
    await this.bestEffort.run(
      { reason: 'stop notice', service: 'Telegram', operation: 'sendMessage' },
      () => this.chat.say(text + serverNote)
    );
    // Answers kept through a Telegram outage go out once it answers (the stop notice above): not cut by the exit
    await within(WORKER.STOP_WRITE_WAIT_MS, this.outage.settled());
    if (this.outage.pending)
      this.logger.error('answers kept for Telegram lost at the stop: Telegram still unavailable', {
        answers: this.outage.pending,
      });
    this.pinned.cancelScheduled();
    await within(WORKER.STOP_WRITE_WAIT_MS, this.pinned.update({ sleeping: true }));
    process.exit(0);
  }
}
