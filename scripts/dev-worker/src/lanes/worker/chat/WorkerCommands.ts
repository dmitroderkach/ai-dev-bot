import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { LIMIT_CONTINUATION } from '../../../constants/limits';
import { PROJECTS } from '../../../constants/projects';
import { TURN_STEPS } from '../../../constants/turnSteps';
import { BestEffort } from '../../../core/BestEffort';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { CompactCommand } from '../../../commands/CompactCommand';
import { LANGUAGE_CALLBACK, LanguageCommand } from '../../../commands/LanguageCommand';
import { ProjectsCommand } from '../../../commands/ProjectsCommand';
import { SettingsCommands } from '../../../commands/SettingsCommands';
import { StepDetailsCommand } from '../../../commands/StepDetailsCommand';
import { VoiceCommand } from '../../../commands/VoiceCommand';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { Interactions } from '../../../services/chat/Interactions';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import { LimitCancelButton } from '../../../services/limits/LimitCancelButton';
import { ScheduledTaskStore } from '../../../services/schedule/ScheduledTaskStore';
import {
  scheduledHtml,
  scheduledKeyboard,
  scheduledOrder,
} from '../../../utils/schedule/ScheduledKeyboards';
import { SCHEDULED_PREFIX, isSeries } from '../../../utils/schedule/ScheduledRecords';
import { draftExpired } from '../../../utils/schedule/SeriesLifecycle';
import {
  autoCompactState,
  describeControl,
  formatWindow,
  splitControl,
  contextWindow,
} from '../../../utils/Settings';
import { stripCallbackPrefix } from '../../../utils/fast-lane/FastLaneCallbacks';
import { parseCallback } from '../../../utils/telegram/TelegramFormat';
import type { CallbackPress } from '../../../types/chat';
import { AgentsView } from '../background/AgentsView';
import { BackgroundTasks } from '../background/BackgroundTasks';
import { MessageDelivery, type QueuedMessage } from '../session/MessageDelivery';
import { RateLimits } from '../turns/RateLimits';
import { untilText } from '../../../utils/claude/ClaudeLimits';
import { percentText, shareText } from '../../../utils/Percent';
import { SavedPlans } from './SavedPlans';
import { ToolPermissions } from '../turns/ToolPermissions';
import { TurnStatusMessage } from '../turns/TurnStatusMessage';
import { WorkerActivity } from '../WorkerActivity';
import { WorkerSettings } from '../settings/WorkerSettings';
import { ClaudeSessionRunner } from '../session/ClaudeSessionRunner';
import { WorkerState } from '../session/WorkerState';
import { WorkerTimeZone } from '../settings/WorkerTimeZone';
import { SimulatedLimit } from '../session/SimulatedLimit';

const STOP_COMMAND = /^\/stop(@\w+)?$/i;
const COMPACT_COMMAND = /^\/compact(@\w+)?(\s+([\s\S]+))?$/i;
const AGENTS_COMMAND = /^\/agents(@\w+)?$/i;
const PLANS_COMMAND = /^\/plans(@\w+)?$/i;
const CONTEXT_COMMAND = /^\/context(@\w+)?$/i;
const BACKGROUND_COMMAND = /^\/background(@\w+)?$/i;
const STATUS_COMMAND = /^\/status(@\w+)?$/i;
const SCHEDULED_COMMAND = /^\/scheduled(@\w+)?$/i;
const PROJECTS_COMMAND = /^\/projects(@\w+)?$/i;
const TIMEZONE_COMMAND = /^\/timezone(@\w+)?(\s+(.+))?$/i;
const VOICE_COMMAND = /^\/voice(@\w+)?(\s+(.+))?$/i;
const LANGUAGE_COMMAND = /^\/language(@\w+)?(\s+(.+))?$/i;
const SIMLIMIT_COMMAND = /^\/simlimit(@\w+)?(\s+(.+))?$/i;
const ANY_COMMAND = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i;

const THOUSAND = 1000;

/**
 * Everything the owner sends the worker, routed: a settings change from the fast lane (control), `/stop`, a button
 * press, the bot's commands answered without a Claude turn (`/model`, `/effort`, `/autocompact`, `/mode`, `/compact`,
 * `/agents`, `/plans`, `/projects`, `/context`, `/background`, `/status`, `/scheduled`, `/timezone`, `/voice`), the answer to a
 * waiting question, and everything else as a message for Claude.
 */
@injectable()
export class WorkerCommands {
  private readonly logger: Logger;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(Chat) private readonly chat: Chat,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(ClaudeSessionRunner) private readonly session: ClaudeSessionRunner,
    @inject(SettingsCommands) private readonly settingsCommands: SettingsCommands,
    @inject(CompactCommand) private readonly compactSwitch: CompactCommand,
    @inject(LanguageCommand) private readonly language: LanguageCommand,
    @inject(MessageDelivery) private readonly delivery: MessageDelivery,
    @inject(AgentsView) private readonly agents: AgentsView,
    @inject(SavedPlans) private readonly plans: SavedPlans,
    @inject(ProjectsCommand) private readonly projects: ProjectsCommand,
    @inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @inject(ToolPermissions) private readonly permissions: ToolPermissions,
    @inject(WorkerTimeZone) private readonly timeZone: WorkerTimeZone,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(VoiceCommand) private readonly voice: VoiceCommand,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(WorkerActivity) private readonly activity: WorkerActivity,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(LimitCancelButton) private readonly limitCancel: LimitCancelButton,
    @inject(TurnStatusMessage) private readonly turnStatus: TurnStatusMessage,
    @inject(StepDetailsCommand) private readonly stepDetails: StepDetailsCommand,
    @inject(StateStore) private readonly store: StateStore,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(SimulatedLimit) private readonly simulated: SimulatedLimit,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('WorkerCommands');
  }

  /** The hosts of the shared commands (set once at start). */
  public configure(): void {
    this.settingsCommands.host = {
      lane: 'w',
      readMeta: async () => this.state.meta,
      applyLive: async (_lane, patch) => {
        if ('model' in patch) return this.settings.setModel(String(patch.model));
        if ('effort' in patch) return this.settings.setEffort(String(patch.effort ?? 'default'));
        if ('mode' in patch) return this.settings.setMode(String(patch.mode), { quiet: true });
        if ('autoCompactWindow' in patch)
          return this.settings.setAutoCompact(patch.autoCompactWindow as number | null);
        return true;
      },
      notifyOther: async (_lane, patch) =>
        this.i18n.t(
          'autoCompactWindow' in patch ? 'worker.fastLaneNextSession' : 'worker.fastLaneNextAnswer'
        ),
      claudeProcess: () => this.session.claudeProcess(),
      windowInForce: (lane) => this.settings.windowInForce(lane),
    };
    this.language.persist = async (language) => {
      await this.settings.setLanguage(language);
      this.delivery.deliverLanguageNote();
    };
    this.language.onChanged = () => this.pinned.scheduleUpdate();
    this.projects.continueWork = (text) => this.delivery.deliver({ text });
    this.compactSwitch.compactLane = async (lane, instructions) => {
      if (lane === 'w') return this.delivery.compact(instructions);
      // The fast lane's compaction is its own: the worker cannot reach that session (the lane switch's `⚡`)
      await this.chat.say(this.i18n.t('worker.fastLaneCompactsItself'));
    };
  }

  /**
   * One message of the queue (the owner's, a button press, a control message). A settings change from the fast lane
   * or a stop is no work: it does not keep an idle worker up.
   */
  public async handle(message: QueuedMessage, receivedAt: number): Promise<void> {
    const command = message.attachments?.length ? '' : (message.text?.trim() ?? '');
    if (message.control) {
      await this.applyControl(message.control);
      return;
    }
    if (message.interrupt || STOP_COMMAND.test(command)) {
      await this.delivery.stopTurn(message);
      return;
    }
    this.state.lastActivity = Date.now();
    this.state.lastOwnerActivity = this.state.lastActivity;
    if (message.callback) {
      await this.onCallback(message.callback);
      return;
    }
    const [, name, argument] = ANY_COMMAND.exec(command) ?? [];
    if (name && (await this.settingsCommands.handleCommand(name.toLowerCase(), argument ?? ''))) {
      return;
    }
    const compact = COMPACT_COMMAND.exec(command);
    if (compact) {
      // Handed over by the fast lane: the owner chose the worker there; typed here: the lane switch
      if (message.handover) await this.delivery.compact(compact[3]);
      else await this.compactSwitch.handleCommand(compact[3] ?? '');
      return;
    }
    if (AGENTS_COMMAND.test(command)) return this.agents.report();
    if (PLANS_COMMAND.test(command)) return this.plans.report();
    if (PROJECTS_COMMAND.test(command)) return this.projects.report();
    if (CONTEXT_COMMAND.test(command)) return this.reportContext();
    if (BACKGROUND_COMMAND.test(command)) return this.background.report();
    if (STATUS_COMMAND.test(command)) return this.pinned.update({ fresh: true });
    if (SCHEDULED_COMMAND.test(command)) return this.reportScheduled();
    const timeZone = TIMEZONE_COMMAND.exec(command);
    if (timeZone) return this.timeZone.command(timeZone[3]);
    const voice = VOICE_COMMAND.exec(command);
    if (voice) return this.voice.voiceCommand(voice[3]);
    const language = LANGUAGE_COMMAND.exec(command);
    if (language) return this.language.command(language[3] ?? '');
    // The limit simulation: a command only in the template's own stack (elsewhere the text goes to Claude as any other)
    const simlimit = this.simulated.enabled ? SIMLIMIT_COMMAND.exec(command) : null;
    if (simlimit) return this.simulated.command(simlimit[3]);
    // While a question / plan / permission prompt waits, the owner's text is its answer
    if (!command.startsWith('/') && this.interactions.answersPending(message)) {
      await this.delivery.answerPending(message);
      return;
    }
    await this.delivery.deliver(message, receivedAt);
  }

  /**
   * A button pressed in the chat (forwarded by dev-bot). One with the fast lane's prefix comes here only in a stack
   * without the fast lane (dev-bot gives every press to the worker then): handled as the worker's own.
   */
  private async onCallback(callback: CallbackPress): Promise<void> {
    // A button may answer what waits for the owner: the progress record follows (debounced)
    this.activity.scheduleProgress();
    const messageId = Number(callback.message_id);
    const parsed = parseCallback(stripCallbackPrefix(callback.data) ?? callback.data);
    const { kind, id, value } = parsed;
    // "✖️ Don't continue" under a limit line (either lane's): the shared record, whatever this worker remembers
    if (kind === LIMIT_CONTINUATION.CALLBACK)
      return this.limitCancel.press(messageId, id, async () => Boolean(this.state.turn));
    // "🔍 Details", its pages and "✖️ Hide": the running turn's message is the worker's, an ended one shows its record
    if (kind === TURN_STEPS.CALLBACK) {
      if (await this.turnStatus.onButton(id, value)) return;
      return this.stepDetails.onButton(messageId, id, value);
    }
    // /model, /effort, /mode buttons of both lanes
    if (await this.settingsCommands.handleCallback(messageId, parsed)) return;
    // The lane switch of /compact
    if (await this.compactSwitch.handleCallback(messageId, parsed)) return;
    if (kind === 'agents') return this.agents.onButton(messageId, Number(id));
    if (kind === 'sch') return this.onScheduledButton(messageId, id);
    if (kind === 'tz') return this.timeZone.onButton(messageId, id, value);
    if (kind === 'retry') return this.delivery.onRetryButton(messageId, id);
    if (kind === 'bg') return this.background.onRestoreButton(messageId, id, value);
    if (kind === 'voice') return this.voice.onVoiceButton(messageId, id, value);
    if (kind === LANGUAGE_CALLBACK) return this.language.onButton(messageId, id);
    if (kind === 'plans') return this.plans.send(Number(id));
    if (kind === PROJECTS.CALLBACK) return this.projects.onButton(messageId, id, value);
    const entry = await this.interactions.pendingForButton(messageId, kind, id);
    if (!entry) return;
    if (kind === 'q') await this.interactions.onQuestionButton(entry, value);
    else if (kind === 'p') await this.permissions.onPlanButton(entry, value);
    else if (kind === 'perm') entry.resolve?.({ decision: value });
  }

  /**
   * A control message (the fast lane changed a setting of the worker or a shared one while it runs): applied to the
   * live session at once, without a model turn, and confirmed in one line.
   */
  private async applyControl(raw: unknown): Promise<void> {
    const parts = splitControl(raw);
    if (!parts) return;
    const { session: live, shared, stopTask } = parts;
    if (stopTask) await this.background.stop(stopTask);
    const applied: Record<string, unknown> = {};
    if ('model' in live && (await this.settings.setModel(String(live.model))))
      applied.model = live.model;
    if ('effort' in live && (await this.settings.setEffort(live.effort ?? 'default')))
      applied.effort = live.effort;
    if ('mode' in live && (await this.settings.setMode(String(live.mode), { quiet: true })))
      applied.mode = live.mode;
    if (Object.keys(shared).length) {
      this.state.patchMeta({ ...shared });
      if (shared.timeZone)
        this.state.notesForClaude.push(
          `[Worker note: the owner's working time zone is now ${shared.timeZone}; read times the owner gives in it.]`
        );
      await this.settings.saveMetaQuietly();
      this.delivery.deliverLanguageNote();
      Object.assign(applied, shared);
    }
    if (Object.keys(applied).length)
      await this.chat.say(
        this.i18n.t('worker.controlApplied', { settings: describeControl(this.i18n, applied) })
      );
  }

  /** One-off tasks and recurring series (expired drafts left out), in /scheduled's order. */
  private async scheduledTasks(): Promise<ReturnType<typeof scheduledOrder>> {
    const now = Date.now();
    const tasks = (await this.scheduled.readAll()).filter((task) =>
      isSeries(task) ? !draftExpired(task, now) : task.dueAt
    );
    return scheduledOrder(tasks);
  }

  /** `/scheduled`: the owner's scheduled tasks with a cancel button each (a series only has 🗑 here). */
  private async reportScheduled(messageId?: number): Promise<void> {
    const tasks =
      (await this.bestEffort.run(
        { reason: 'scheduled tasks', service: 'S3', operation: 'listObjects' },
        () => this.scheduledTasks()
      )) ?? [];
    const html = scheduledHtml(this.i18n, tasks, this.zone.get());
    const keyboard = scheduledKeyboard(this.i18n, tasks);
    if (messageId) await this.chat.editHtml(messageId, html, keyboard);
    else await this.chat.sayHtml(html, keyboard);
  }

  /** A cancel button of `/scheduled`: the task deleted (a plan limit continuation's: the continuation cancelled too). */
  private async onScheduledButton(messageId: number, id: string): Promise<void> {
    if (/^[\w-]+$/.test(id)) {
      this.logger.info(`scheduled task ${id} cancelled by the owner's button`);
      await this.limitCancel.cancelFromScheduled(id);
      await this.bestEffort.run(
        { reason: 'cancel a scheduled task', service: 'S3', operation: 'deleteObject' },
        () => this.store.delete(`${SCHEDULED_PREFIX}${id}.json`)
      );
    }
    this.pinned.scheduleUpdate();
    await this.reportScheduled(messageId);
  }

  /** `/context`: "ctx 61% · 5h 12% ↻2h15m · week 14% ↻Fri 21:00", answered without a Claude turn. */
  private async reportContext(): Promise<void> {
    const context = await this.settings.contextUsage();
    const windows = await this.limits.planWindows();
    const parts = [`ctx ${percentText(context?.percentage)}`];
    const five = windows.five_hour;
    parts.push(
      five
        ? `5h ${shareText(five.utilization)}${five.resetsAt ? ` ↻${untilText(five.resetsAt)}` : ''}`
        : '5h ?'
    );
    const week = windows.seven_day;
    parts.push(
      week
        ? `week ${shareText(week.utilization)}${week.resetsAt ? ` ↻${this.limits.weekdayTimeText(week.resetsAt)}` : ''}`
        : 'week ?'
    );
    const lines = [parts.join(' · ')];
    if (context) {
      lines.push(
        this.i18n.t('worker.contextTokens', {
          used: Math.round(Number(context.totalTokens) / THOUSAND),
          max: Math.round(Number(context.rawMaxTokens) / THOUSAND),
          model: String((context as { model?: string }).model),
        })
      );
      // The auto-compact window in force and where compaction starts; the one set when it waits for the next start
      const live = contextWindow(context);
      const state = autoCompactState(this.i18n, this.settings.workerAutoCompact(), {
        inForce: live?.window,
        source: live?.source,
      });
      lines.push(
        this.i18n.t('worker.contextAutoCompact', {
          state: state.text,
          threshold:
            typeof live?.threshold === 'number'
              ? this.i18n.t('worker.contextCompactsFrom', { window: formatWindow(live.threshold) })
              : '',
        })
      );
    }
    if (!five && !week) lines.push(this.i18n.t('worker.limitsAfterFirstAnswer'));
    await this.chat.say(lines.join('\n'));
  }
}
