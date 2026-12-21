import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { STATE_KEYS } from '../../../constants/state';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { backgroundStopKeyboard } from '../../../utils/background/BackgroundKeyboards';
import {
  type BackgroundRecord,
  validBackgroundTaskId,
} from '../../../utils/background/BackgroundRecords';
import { keepPending } from '../../../utils/claude/CompactText';
import { workerLiveness } from '../../../utils/state/ProgressRecord';
import { controlText, formatWindow, validControl } from '../../../utils/Settings';
import { percentText, shareText } from '../../../utils/Percent';
import { currentWindows, type StatusRecord } from '../../../utils/state/StatusView';
import { escapeHtml } from '../../../utils/telegram/TelegramFormat';
import { FastLaneWorkerLink } from './FastLaneWorkerLink';

const BACKGROUND_RECORDS_MAX = 20;
const MS_PER_SECOND = 1000;

/**
 * The fast lane's commands about the worker, answered from its records (state/progress.json, state/status.json, the
 * background records) or handed to the running worker: `/background` (with stop buttons), `/context`, `/agents`,
 * `/stop` and the worker's `/compact` (a sleeping worker is started for it only after the owner's button).
 */
@injectable()
export class FastLaneWorkerCommands {
  private readonly logger: Logger;
  /** Instructions of "start the worker and compact?" questions (token -> text), kept for the owner's button. */
  private readonly pendingWorkerCompact = new Map<string, string>();

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(StateStore) private readonly store: StateStore,
    @inject(FastLaneWorkerLink) private readonly link: FastLaneWorkerLink,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneWorkerCommands');
  }

  private sinceText(iso: string | undefined): string {
    return iso ? this.i18n.t('commands.since', { time: String(iso).slice(11, 16) }) : '';
  }

  /** `/background`: the running worker's tasks with a stop button each, or the ones a stopped run left. */
  public async reportBackground(): Promise<void> {
    const record = await this.link.progress();
    if (record && ['running', 'busy'].includes(workerLiveness(record))) {
      const tasks = record.backgroundTasks ?? [];
      if (!tasks.length) {
        await this.chat.say(this.i18n.t('commands.noBackground'));
        return;
      }
      const lines = [
        this.i18n.t('commands.backgroundHeader', { count: tasks.length }),
        ...tasks.map(
          (task, i) =>
            `${i + 1}. ${escapeHtml(task.type)}: ${escapeHtml(task.description)} (${this.sinceText(task.since)})`
        ),
      ];
      await this.chat.sayHtml(lines.join('\n'), backgroundStopKeyboard(this.i18n, tasks));
      return;
    }
    const keys = (await this.store.list(STATE_KEYS.BACKGROUND_PREFIX)).filter((key) =>
      key.endsWith('.json')
    );
    if (!keys.length) {
      await this.chat.say(this.i18n.t('commands.asleepNoBackground'));
      return;
    }
    const records: BackgroundRecord[] = [];
    for (const key of keys.slice(0, BACKGROUND_RECORDS_MAX)) {
      try {
        records.push(JSON.parse((await this.store.get(key)) ?? '{}') as BackgroundRecord);
      } catch (error) {
        this.logger.warn(`background record ${key} unreadable`, { error });
      }
    }
    await this.chat.say(
      [
        this.i18n.t('commands.asleepBackgroundHeader', { count: records.length }),
        ...records.map(
          (task, i) =>
            `${i + 1}. ${task.description || task.command || task.prompt || task.taskId} (${this.sinceText(task.startedAt)})`
        ),
      ].join('\n')
    );
  }

  /** `/context`: Claude's plan windows and each lane's context, as both lanes last saw them (state/status.json). */
  public async reportContext(): Promise<void> {
    const status = (await this.link.read<StatusRecord>(STATE_KEYS.STATUS)) ?? {};
    const windows = currentWindows(status.shared?.windows ?? {});
    const { timeZone } = (await this.link.settings()).shared;
    const time = (unix: number | null | undefined, withDay: boolean) =>
      unix
        ? new Date(unix * MS_PER_SECOND).toLocaleString(this.i18n.locale, {
            timeZone,
            ...(withDay ? { weekday: 'short' } : {}),
            hour: '2-digit',
            minute: '2-digit',
          })
        : '?';
    const window = (name: string, label: string, withDay: boolean) =>
      windows[name]
        ? `${label} ${shareText(windows[name].utilization)} ↻${time(windows[name].resetsAt, withDay)}`
        : `${label} ?`;
    const ctx = (lane: 'worker' | 'fastLane') => {
      const figures = status[lane] ?? {};
      const used =
        typeof figures.ctx === 'number'
          ? this.i18n.t('commands.ctxAt', {
              percent: percentText(figures.ctx),
              time: String(figures.updatedAt ?? '').slice(11, 16),
            })
          : 'ctx ?';
      // The auto-compact window and where compaction starts (getContextUsage, as the lane last saw it)
      const size =
        typeof figures.ctxWindow === 'number'
          ? this.i18n.t('commands.ctxWindow', { window: formatWindow(figures.ctxWindow) }) +
            (typeof figures.ctxThreshold === 'number'
              ? this.i18n.t('commands.ctxThreshold', {
                  threshold: formatWindow(figures.ctxThreshold),
                })
              : '')
          : '';
      return `${used}${size}`;
    };
    await this.chat.say(
      [
        `📊 ${window('five_hour', this.i18n.t('commands.fiveHours'), false)} · ${window('seven_day', this.i18n.t('commands.week'), true)}`,
        this.i18n.t('commands.contextWorker', { ctx: ctx('worker') }),
        this.i18n.t('commands.contextFastLane', { ctx: ctx('fastLane') }),
      ].join('\n')
    );
  }

  /**
   * `/agents`: switching to a subagent needs the worker's live session, so a running worker gets the command itself
   * and answers with its own list and switch buttons. A sleeping worker has no subagents. If the hand-over fails, the
   * list from the worker's progress record.
   */
  public async reportAgents(): Promise<void> {
    const record = await this.link.progress();
    if (!record || !['running', 'busy'].includes(workerLiveness(record))) {
      await this.chat.say(this.i18n.t('commands.agentsAsleep'));
      return;
    }
    // Only for the running worker: dev-bot does not start one for it (start: false)
    const handed = await this.link.toWorker(
      { text: '/agents', start: false },
      this.i18n.t('commands.reasonAgents')
    );
    if (!/^Handing over failed/.test(handed)) return;
    const agents = record.agents ?? [];
    if (!agents.length) {
      await this.chat.say(this.i18n.t('commands.noAgents'));
      return;
    }
    await this.chat.say(
      [
        this.i18n.t('commands.agentsHeader', { count: agents.length }),
        ...agents.map(
          (agent, i) => `${i + 1}. ${agent.description} (${this.sinceText(agent.since)})`
        ),
        this.i18n.t('commands.agentsRetry'),
      ].join('\n')
    );
  }

  /** A /background stop button: the running worker stops that task (control message `stopTask`). */
  public async stopBackgroundTask(messageId: number, id: string): Promise<void> {
    await this.chat.editButtons(messageId);
    const taskId = validBackgroundTaskId(id);
    const record = await this.link.progress();
    const task = (record?.backgroundTasks ?? []).find((item) => item.id === taskId);
    if (!taskId || !record || !['running', 'busy'].includes(workerLiveness(record)) || !task) {
      await this.chat.say(this.i18n.t('commands.backgroundGone'));
      return;
    }
    const control = validControl({ stopTask: taskId });
    await this.link.toWorker(
      { text: controlText(control), control: (control ?? {}) as Record<string, unknown> },
      this.i18n.t('commands.reasonStopBackground')
    );
    // A control message: dev-bot says nothing in the chat for it, so this is the event's only line
    await this.chat.say(
      this.i18n.t('commands.stopBackgroundSent', {
        task: String(task.description || task.type),
      })
    );
  }

  /** `/stop`: the worker's running turn is interrupted; an idle (or gone) worker is never started for it. */
  public async stopCommand(): Promise<void> {
    const record = await this.link.progress();
    // A stale record (a crashed worker) is not running anything: /stop must never start one
    if (workerLiveness(record) !== 'busy') {
      await this.chat.say(this.i18n.t('commands.workerIdle'));
      return;
    }
    // dev-bot shows the hand-over in the chat ("🛠 Handed over to the worker"); a failed one is reported by the
    // hand-over itself: no line of this lane, so the owner sees the event once
    await this.link.toWorker(
      { text: '/stop', interrupt: true, start: false, reason: 'the owner sent /stop' },
      this.i18n.t('commands.reasonStop')
    );
  }

  /** The worker's `/compact`: needs the worker's session; a sleeping worker is started only after the owner's button. */
  public async compactWorker(instructions: string): Promise<void> {
    const text = `/compact${instructions ? ` ${instructions}` : ''}`;
    if (await this.link.workerRunning()) {
      // Only for the running worker: dev-bot does not start one for it (start: false)
      // dev-bot shows the hand-over in the chat (as for /stop: one line per event)
      await this.link.toWorker({ text, start: false }, this.i18n.t('commands.reasonCompact'));
      return;
    }
    const yes = instructions
      ? `compact:yes:${keepPending(this.pendingWorkerCompact, instructions)}`
      : 'compact:yes';
    await this.chat.sayHtml(this.i18n.t('commands.compactAsk'), {
      inline_keyboard: [
        [
          { text: this.i18n.t('commands.compactYes'), callback_data: yes },
          { text: this.i18n.t('commands.compactNo'), callback_data: 'compact:no' },
        ],
      ],
    });
  }

  /** The "start the worker and compact?" buttons (`compact:yes[:<token>]`, `compact:no`). */
  public async compactButton(messageId: number, id: string, value: string): Promise<void> {
    await this.chat.editButtons(messageId);
    if (id !== 'yes') return;
    // Its instructions were kept for the button; gone (another sandbox): asked again rather than dropped
    if (value && !this.pendingWorkerCompact.has(value)) {
      await this.chat.say(this.i18n.t('commands.compactOutdated'));
      return;
    }
    const instructions = value ? (this.pendingWorkerCompact.get(value) ?? '') : '';
    this.pendingWorkerCompact.delete(value);
    // The owner confirmed starting the worker for it (the default start of a hand-over); dev-bot says it starts
    // the worker for the task ("🛠 Long task: starting the worker…"), so nothing more from this lane
    await this.link.toWorker(
      { text: `/compact${instructions ? ` ${instructions}` : ''}` },
      this.i18n.t('commands.reasonCompact')
    );
  }
}
