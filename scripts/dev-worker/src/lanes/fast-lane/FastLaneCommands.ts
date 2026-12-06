import { languagesFrom } from '../../constants/i18n';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../di/decorators';
import { GeocodingClient } from '../../clients/GeocodingClient';
import { StateStore } from '../../clients/StateStore';
import type { LaneCode } from '../../constants/chat';
import { STATE_KEYS } from '../../constants/state';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { FastLaneSession } from './FastLaneSession';
import { HandOverService } from './HandOverService';
import { Chat } from '../../services/Chat';
import { OwnerTimeZone } from '../../services/OwnerTimeZone';
import { PinnedStatus } from '../../services/PinnedStatus';
import { ScheduledTaskStore } from '../../services/ScheduledTaskStore';
import { SeriesConfirmations } from '../../services/SeriesConfirmations';
import { VoiceService } from '../../services/VoiceService';
import type { IncomingMessage } from '../../types/chat';
import type { ProgressRecord } from '../../types/progress';
import type {
  RepeatRule,
  ScheduledRecord,
  SeriesChange,
  SeriesChangeResult,
} from '../../types/scheduled';
import type { ContextWindow, ControlPatch, MetaFile, SettingsFile } from '../../types/settings';
import { backgroundStopKeyboard } from '../../utils/BackgroundKeyboards';
import { type BackgroundRecord, validBackgroundTaskId } from '../../utils/BackgroundRecords';
import {
  scheduledHtml,
  scheduledKeyboard,
  scheduledOrder,
  unskipKeyboard,
} from '../../utils/ScheduledKeyboards';
import { timeZoneZoneKeyboard } from '../../utils/TimeZoneKeyboards';
import { keepPending } from '../../utils/CompactText';
import { describeRule } from '../../utils/Recurrence';
import { isSeries, SCHEDULED_PREFIX, validTaskId } from '../../utils/ScheduledRecords';
import { localWhen } from '../../utils/ScheduledText';
import {
  activateSeries,
  confirmUpdate,
  draftExpired,
  dropUpdate,
  pauseSeries,
  resumeSeries,
  seriesVersion,
  skipNext,
  unskipSeries,
} from '../../utils/SeriesLifecycle';
import { workerLiveness, workerReachable } from '../../utils/ProgressRecord';
import { isTimeZone, timeZoneChoices } from '../../utils/TimeZones';
import {
  contextWindow,
  controlText,
  formatWindow,
  resolveSettings,
  SETTINGS_KEY,
  settingsUpdate,
  validControl,
} from '../../utils/Settings';
import type { StatusRecord } from '../../utils/StatusView';
import { escapeHtml, planTitle, type ParsedCallback } from '../../utils/TelegramFormat';
import { Translator } from '../../i18n/Translator';
import { CompactCommand } from '../../commands/CompactCommand';
import { LANGUAGE_CALLBACK, LanguageCommand } from '../../commands/LanguageCommand';
import { SettingsCommands } from '../../commands/SettingsCommands';

const PLANS_LIST_MAX = 10;
const BACKGROUND_RECORDS_MAX = 20;
const SERIES_TEXT_MAX = 200;
const DECISION_STAMP_CHARS = 16;
const COMMAND_LIST =
  '/model, /effort, /autocompact, /mode, /voice, /language, /timezone, /scheduled, /plans, /status, /context, /background, /agents, /stop, /compact, /up, /down';

/** { name, argument } of a command message ("/model opus" → model, "opus"), or null when it is not one. */
export function parseCommand(text: unknown): { name: string; argument: string } | null {
  const value = String(text ?? '').trim();
  const match = /^\/([a-z_]+)(@\w+)?(?:\s+([\s\S]*))?$/i.exec(value);
  if (!match) return value.startsWith('/') ? { name: '', argument: '' } : null;
  return { name: match[1].toLowerCase(), argument: (match[3] ?? '').trim() };
}

const errorText = (error: unknown): string => String((error as Error)?.message ?? error);

/**
 * The chat commands in the fast lane: a message starting with "/" never reaches Claude Code there (its built-in
 * commands would answer). dev-bot keeps /up, /down, /start; everything else is answered here, without waking the
 * working worker:
 *
 * - per lane, with a lane switch (SettingsCommands, the same the worker uses): /model, /effort, /autocompact, /mode;
 * - shared settings (state/settings.json `shared`): /voice, /language (LanguageCommand, shared with the worker),
 *   /timezone; a running worker gets the change as a control message;
 * - from S3: /scheduled (cancel buttons), /plans (the plan file), /status (the pinned status of both lanes),
 *   /background, /context, /agents;
 * - /stop (interrupts the worker's running turn); /compact (CompactCommand: the fast lane's own session, or the
 *   worker's, which is started only after the owner's button).
 */
@injectable()
export class FastLaneCommands {
  private readonly logger: Logger;
  private readonly inboxDir: string;
  /** Instructions of "start the worker and compact?" questions (token -> text), kept for the owner's button. */
  private readonly pendingWorkerCompact = new Map<string, string>();

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(SeriesConfirmations) private readonly confirmations: SeriesConfirmations,
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(SettingsCommands) private readonly settingsCommands: SettingsCommands,
    @inject(CompactCommand) private readonly compact: CompactCommand,
    @inject(LanguageCommand) private readonly language: LanguageCommand,
    @inject(GeocodingClient) private readonly geocoding: GeocodingClient,
    @inject(HandOverService) private readonly handOver: HandOverService,
    @inject(FastLaneSession) private readonly session: FastLaneSession,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneCommands');
    this.inboxDir = config.string('CHAT_INBOX_DIR', '/tmp/inbox');
    // A shared setting: settings.json, and a running worker gets it as a control message
    this.language.persist = (language) => this.setShared({ language });
    // The pinned status in the new language at once (a button press's hold lets it run when the press is done)
    this.language.onChanged = () => void this.pinned.update();
    this.settingsCommands.host = {
      lane: 'f',
      readMeta: () => this.meta(),
      applyLive: async (_lane, patch) => {
        const current = (await this.read<SettingsFile>(SETTINGS_KEY)) ?? {};
        await this.session.applyFastLane(
          resolveSettings(settingsUpdate('f', patch)(current), null).fastLane
        );
        return true;
      },
      notifyOther: async (_lane, patch) => {
        // The auto-compact window is no control message (dev-bot's control keys are a gate list): the worker reads it
        // from settings.json before its next turn, and Claude Code takes it at the worker's next start
        if ('autoCompactWindow' in patch) return this.i18n.t('commands.workerFromNextStart');
        if (await this.workerRunning()) {
          await this.sendControl(patch);
          return this.i18n.t('commands.passedToWorker');
        }
        return this.i18n.t('commands.workerAtNextStart');
      },
      windowInForce: (lane) => this.windowInForce(lane),
    };
    this.compact.compactLane = (lane, instructions) =>
      lane === 'f' ? this.session.compactOwn(instructions) : this.compactWorker(instructions);
  }

  /** An object of the state bucket as JSON; an unreadable one counts as none (best effort). */
  private read<T>(key: string): Promise<T | null> {
    return this.bestEffort
      .run({ reason: `${key} read`, service: 'S3', operation: 'getObject' }, () =>
        this.store.getJson<T>(key)
      )
      .then((value) => value ?? null);
  }

  private progress(): Promise<ProgressRecord | null> {
    return this.read<ProgressRecord>(STATE_KEYS.PROGRESS);
  }

  private meta(): Promise<MetaFile | null> {
    return this.read<MetaFile>(STATE_KEYS.META);
  }

  /** Running, busy or starting (it queues what comes before it is ready); a stale record is a worker that is gone. */
  private async workerRunning(): Promise<boolean> {
    return workerReachable(await this.progress());
  }

  private async settings() {
    return resolveSettings(await this.read<SettingsFile>(SETTINGS_KEY), await this.meta());
  }

  private toWorker(message: IncomingMessage, reason: string): Promise<string> {
    return this.handOver.handOverRaw(message, reason);
  }

  /** A setting of the running worker as a control message (its text is the same command, as a fallback). */
  private async sendControl(patch: Record<string, unknown>): Promise<void> {
    const control = validControl(patch);
    if (control)
      await this.toWorker(
        { text: controlText(control), control: control as Record<string, unknown> },
        this.i18n.t('commands.reasonSettings')
      );
  }

  private async windowInForce(lane: LaneCode): Promise<ContextWindow | null> {
    if (lane === 'f') {
      const own = await this.session.ownContext();
      if (own) return contextWindow(own);
    }
    // The other lane (or no live session here): its last figures in the pinned status record
    const status = await this.read<StatusRecord>(STATE_KEYS.STATUS);
    const figures = status?.[lane === 'f' ? 'fastLane' : 'worker'];
    if (lane === 'w' && !['running', 'busy'].includes(workerLiveness(await this.progress())))
      return null;
    return typeof figures?.ctxWindow === 'number'
      ? {
          window: figures.ctxWindow,
          source: figures.ctxWindowSource ?? null,
          threshold: figures.ctxThreshold ?? null,
        }
      : null;
  }

  /** A shared setting (time zone, voice): settings.json, and the running worker gets it at once. */
  public async setShared(patch: ControlPatch): Promise<void> {
    await this.store.updateJson<SettingsFile>(
      SETTINGS_KEY,
      settingsUpdate('s', patch as Record<string, unknown>)
    );
    if (await this.workerRunning()) await this.sendControl(patch as Record<string, unknown>);
  }

  // ------------------------------------------------------------------------------------------ /timezone

  private localTime(timeZone: string): string {
    return new Date().toLocaleString(this.i18n.locale, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  private async setTimeZone(timeZone: string, place: string | null): Promise<void> {
    await this.setShared({ timeZone });
    // This lane's own view at once (it read the zone at the invocation's start), as the worker's
    this.zone.set(timeZone);
    this.session.applyTimeZone(timeZone);
    // Series run at the owner's wall clock in the current zone: their next run moves with it at once
    const moved = await this.scheduled.retimeAll(timeZone);
    const time = this.localTime(timeZone);
    await this.chat.say(
      [
        place
          ? this.i18n.t('commands.timeZoneSetPlace', { zone: timeZone, place, time })
          : this.i18n.t('commands.timeZoneSet', { zone: timeZone, time }),
        ...(moved ? [this.i18n.t('commands.seriesMoved', { count: moved })] : []),
        this.i18n.t('commands.oncallSchedule'),
      ].join('\n')
    );
    // The pinned status shows the new zone (after the line; a button press's hold lets it run when the press is done)
    void this.pinned.update();
  }

  private async timeZoneCommand(argument: string): Promise<void> {
    if (!argument) {
      const { timeZone } = (await this.settings()).shared;
      await this.chat.say(
        this.i18n.t('commands.timeZoneNow', { zone: timeZone, time: this.localTime(timeZone) })
      );
      return;
    }
    if (isTimeZone(argument)) return this.setTimeZone(argument, null);
    let results;
    try {
      results = await this.geocoding.searchPlaces(argument, languagesFrom(this.i18n.current));
    } catch (error) {
      this.logger.warn('geocoding failed', { error });
      await this.chat.say(this.i18n.t('commands.geocoderDown'));
      return;
    }
    const { choices, auto, guessed } = timeZoneChoices(results, argument);
    if (!choices.length) {
      await this.chat.say(this.i18n.t('commands.cityNotFound', { city: argument }));
      return;
    }
    if (auto && !guessed)
      return this.setTimeZone(auto, choices.length === 1 ? choices[0].label : argument);
    if (auto) {
      await this.setTimeZone(auto, choices[0].label);
      await this.chat.sayHtml(
        this.i18n.t('commands.wrongCity'),
        timeZoneZoneKeyboard(choices.slice(1))
      );
      return;
    }
    await this.chat.sayHtml(
      this.i18n.t('commands.whichCity', { city: escapeHtml(argument) }),
      timeZoneZoneKeyboard(choices)
    );
  }

  // ------------------------------------------------------------------------------------------ /scheduled

  /** One-off tasks and series (expired drafts left out), in the order /scheduled numbers them. */
  private async scheduledTasks(): Promise<ScheduledRecord[]> {
    const now = Date.now();
    const tasks = (await this.scheduled.readAll()).filter(
      (task) => task.id && (isSeries(task) ? !draftExpired(task, now) : task.dueAt)
    );
    return scheduledOrder(tasks);
  }

  public async reportScheduled(messageId?: number): Promise<void> {
    const tasks = await this.scheduledTasks();
    const { timeZone } = (await this.settings()).shared;
    const html = scheduledHtml(this.i18n, tasks, timeZone);
    const keyboard = scheduledKeyboard(this.i18n, tasks, { seriesButtons: true, timeZone });
    if (messageId) await this.chat.editHtml(messageId, html, keyboard);
    else await this.chat.sayHtml(html, keyboard);
  }

  /** The confirmation of a draft or a change waiting (SeriesConfirmations); true when one was sent. */
  public announceSeries(id: string, options: { tainted?: boolean } = {}): Promise<boolean> {
    return this.confirmations.announce(id, options);
  }

  /**
   * A series button (`series:<id>:<action>`): from a confirmation (ok / no / upd-ok / upd-no: the owner's ✅ is what
   * activates a series or applies a change) or from /scheduled (pause / resume / skip / unskip / del). Conditional
   * writes: a record that changed meanwhile is shown again instead of being written over.
   */
  private async seriesButton(messageId: number, id: string, value: string): Promise<void> {
    const taskId = validTaskId(id);
    const [action, version] = String(value ?? '').split(':');
    const fromConfirmation = ['ok', 'no', 'upd-ok', 'upd-no'].includes(action);
    if (fromConfirmation) await this.chat.editButtons(messageId);
    if (!taskId) {
      await this.chat.say(this.i18n.t('commands.outdated'));
      return;
    }
    if (action === 'show') {
      // /scheduled: the full confirmation (rule, dates, task, warning) with its own versioned ✅
      if (await this.announceSeries(taskId)) return;
      return this.reportScheduled(messageId);
    }
    const { timeZone } = (await this.settings()).shared;
    const now = Date.now();
    // ✅ applies only the version the owner was shown; a record rewritten since is shown again (below)
    const shown = (record: ScheduledRecord, apply: () => SeriesChange): SeriesChange =>
      seriesVersion(record) === version ? apply() : { stale: true, error: 'changed since shown' };
    const operations: Record<string, (record: ScheduledRecord) => SeriesChange> = {
      ok: (record) =>
        shown(record, () =>
          draftExpired(record, now)
            ? { delete: true, expired: true }
            : activateSeries(record, now, timeZone)
        ),
      no: (record) =>
        record.state === 'draft' ? { delete: true } : { error: 'the series is no longer a draft' },
      'upd-ok': (record) => shown(record, () => confirmUpdate(record, now, timeZone)),
      'upd-no': (record) => dropUpdate(record),
      pause: (record) => pauseSeries(record),
      resume: (record) => resumeSeries(record, now, timeZone),
      skip: (record) => {
        const out = skipNext(record, now, timeZone);
        return out.finished ? { ...out, delete: true } : out;
      },
      // `series:<id>:unskip[:YYYYMMDD]`: the date under a skip message, none from /scheduled (the nearest ahead)
      unskip: (record) =>
        unskipSeries(
          record,
          {
            date: /^\d{8}$/.test(version ?? '')
              ? `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6)}`
              : undefined,
          },
          now,
          timeZone
        ),
      del: () => ({ delete: true }),
    };
    if (!operations[action]) {
      await this.chat.say(this.i18n.t('commands.outdated'));
      return;
    }
    let result: SeriesChangeResult;
    try {
      result = await this.scheduled.changeSeries(taskId, operations[action]);
    } catch (error) {
      this.logger.warn(`series ${taskId} ${action} failed`, { error });
      result = { error: errorText(error) };
    }
    this.logger.info(
      `series ${taskId}: ${action} by the owner's button: ${result.error ?? 'done'}`
    );
    if (result.conflict || result.stale) {
      await this.chat.say(
        this.i18n.t(result.stale ? 'scheduled.staleShown' : 'scheduled.staleConflict')
      );
      if (fromConfirmation && (await this.announceSeries(taskId))) return;
      return this.reportScheduled();
    }
    if (result.error && !result.before) {
      await this.chat.say(this.i18n.t('scheduled.seriesGone'));
      return;
    }
    const done = result;
    if (!fromConfirmation) {
      if (done.skipped && done.deleted)
        await this.chat.say(this.i18n.t('scheduled.skipLast', { date: done.skipped }));
      else if (done.skipped)
        // A skip can be undone (owner, 2026-12-02): the button brings this date back
        await this.chat.sayHtml(
          escapeHtml(this.i18n.t('scheduled.skip', { date: done.skipped })),
          unskipKeyboard(this.i18n, taskId, done.skipped)
        );
      else if (done.restored)
        await this.chat.say(
          this.i18n.t('scheduled.restored', { date: done.restored }) +
            (done.record?.state === 'active' && done.record.dueAt
              ? this.i18n.t('scheduled.restoredNext', {
                  when: localWhen(this.i18n, done.record.dueAt, timeZone),
                })
              : '')
        );
      else if (done.error)
        await this.chat.say(this.i18n.t('scheduled.failed', { error: done.error }));
      return this.reportScheduled(messageId);
    }
    const before = done.before as ScheduledRecord;
    if (done.error) {
      await this.chat.say(this.i18n.t('scheduled.failed', { error: done.error }));
      return;
    }
    const record = done.record as ScheduledRecord;
    if (action === 'ok') {
      if (done.expired) {
        await this.chat.say(this.i18n.t('scheduled.draftExpired'));
        return;
      }
      await this.chat.say(
        this.i18n.t('scheduled.created', {
          rule: describeRule(this.i18n, record.repeat as RepeatRule),
          text: String(before.text).slice(0, SERIES_TEXT_MAX),
          when: localWhen(this.i18n, String(record.dueAt), timeZone),
        })
      );
      return;
    }
    if (action === 'no') {
      await this.chat.say(this.i18n.t('scheduled.draftDeleted'));
      return;
    }
    if (action === 'upd-ok') {
      await this.chat.say(
        this.i18n.t('scheduled.changed', {
          rule: describeRule(this.i18n, record.repeat as RepeatRule),
          text: String(record.text).slice(0, SERIES_TEXT_MAX),
        }) +
          (record.state === 'active'
            ? this.i18n.t('scheduled.changedNext', {
                when: localWhen(this.i18n, String(record.dueAt), timeZone),
              })
            : '')
      );
      return;
    }
    await this.chat.say(this.i18n.t('scheduled.changeCancelled'));
  }

  // ------------------------------------------------------------------------------------------ /plans

  private async plansListed(): Promise<string[]> {
    const keys = (await this.store.list(STATE_KEYS.PLANS_PREFIX)).filter((key) =>
      key.endsWith('.md')
    );
    return keys
      .map((key) => key.slice(STATE_KEYS.PLANS_PREFIX.length))
      .sort((a, b) => (a.slice(0, -3) < b.slice(0, -3) ? 1 : -1))
      .slice(0, PLANS_LIST_MAX);
  }

  private async reportPlans(): Promise<void> {
    const names = await this.plansListed();
    if (!names.length) {
      await this.chat.say(this.i18n.t('commands.noPlans'));
      return;
    }
    const texts = await Promise.all(
      names.map(async (name) => (await this.store.get(`${STATE_KEYS.PLANS_PREFIX}${name}`)) ?? '')
    );
    const lines = names.map((name, i) => {
      const title = planTitle(this.i18n, texts[i]) || name;
      const decision = texts[i].match(/_Decision \([^)]*\): (.*)_\s*$/)?.[1] ?? 'not decided';
      return `<b>${i + 1}.</b> ${escapeHtml(title)}\n<i>${escapeHtml(name.slice(0, DECISION_STAMP_CHARS).replace('T', ' '))} · ${escapeHtml(decision)}</i>`;
    });
    await this.chat.sayHtml(
      `${this.i18n.t('commands.plansHeader', { prefix: STATE_KEYS.PLANS_PREFIX })}\n\n${lines.join('\n')}`,
      {
        inline_keyboard: [
          names.map((_, i) => ({ text: String(i + 1), callback_data: `plans:${i}` })),
        ],
      }
    );
  }

  private async sendPlan(index: number): Promise<void> {
    const name = (await this.plansListed())[index];
    if (!name) {
      await this.chat.say(this.i18n.t('commands.planGone'));
      return;
    }
    const path = join(this.inboxDir, name.replace(/[^\w.-]/g, '_'));
    mkdirSync(this.inboxDir, { recursive: true });
    writeFileSync(path, (await this.store.get(`${STATE_KEYS.PLANS_PREFIX}${name}`)) ?? '');
    await this.chat.sendFile(path);
  }

  // ------------------------------------------------------------------------------------------ the worker's records

  private sinceText(iso: string | undefined): string {
    return iso ? this.i18n.t('commands.since', { time: String(iso).slice(11, 16) }) : '';
  }

  /** `/background`: the running worker's tasks with a stop button each, or the ones a stopped run left. */
  private async reportBackground(): Promise<void> {
    const record = await this.progress();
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
  private async reportContext(): Promise<void> {
    const status = (await this.read<StatusRecord>(STATE_KEYS.STATUS)) ?? {};
    const windows = status.shared?.windows ?? {};
    const { timeZone } = (await this.settings()).shared;
    const time = (unix: number | null | undefined, withDay: boolean) =>
      unix
        ? new Date(unix * 1000).toLocaleString(this.i18n.locale, {
            timeZone,
            ...(withDay ? { weekday: 'short' } : {}),
            hour: '2-digit',
            minute: '2-digit',
          })
        : '?';
    const window = (name: string, label: string, withDay: boolean) =>
      windows[name]
        ? `${label} ${Math.round(windows[name].utilization * 100)}% ↻${time(windows[name].resetsAt, withDay)}`
        : `${label} ?`;
    const ctx = (lane: 'worker' | 'fastLane') => {
      const figures = status[lane] ?? {};
      const used =
        typeof figures.ctx === 'number'
          ? this.i18n.t('commands.ctxAt', {
              percent: Math.round(figures.ctx),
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
  private async reportAgents(): Promise<void> {
    const record = await this.progress();
    if (!record || !['running', 'busy'].includes(workerLiveness(record))) {
      await this.chat.say(this.i18n.t('commands.agentsAsleep'));
      return;
    }
    // Only for the running worker: dev-bot does not start one for it (start: false)
    const handed = await this.toWorker(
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
  private async stopBackgroundTask(messageId: number, id: string): Promise<void> {
    await this.chat.editButtons(messageId);
    const taskId = validBackgroundTaskId(id);
    const record = await this.progress();
    const task = (record?.backgroundTasks ?? []).find((item) => item.id === taskId);
    if (!taskId || !record || !['running', 'busy'].includes(workerLiveness(record)) || !task) {
      await this.chat.say(this.i18n.t('commands.backgroundGone'));
      return;
    }
    const control = validControl({ stopTask: taskId });
    await this.toWorker(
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

  private async stopCommand(): Promise<void> {
    const record = await this.progress();
    // A stale record (a crashed worker) is not running anything: /stop must never start one
    if (workerLiveness(record) !== 'busy') {
      await this.chat.say(this.i18n.t('commands.workerIdle'));
      return;
    }
    // dev-bot shows the hand-over in the chat ("🛠 Handed over to the worker"); a failed one is reported by the
    // hand-over itself: no line of this lane, so the owner sees the event once
    await this.toWorker(
      { text: '/stop', interrupt: true, start: false, reason: 'the owner sent /stop' },
      this.i18n.t('commands.reasonStop')
    );
  }

  /** The worker's `/compact`: needs the worker's session; a sleeping worker is started only after the owner's button. */
  private async compactWorker(instructions: string): Promise<void> {
    const text = `/compact${instructions ? ` ${instructions}` : ''}`;
    if (await this.workerRunning()) {
      // Only for the running worker: dev-bot does not start one for it (start: false)
      // dev-bot shows the hand-over in the chat (as for /stop: one line per event)
      await this.toWorker({ text, start: false }, this.i18n.t('commands.reasonCompact'));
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

  /** Handle a command message; true when it was one (it never goes to Claude Code). */
  public async handleCommand(text: string): Promise<boolean> {
    const command = parseCommand(text);
    if (!command) return false;
    const { name, argument } = command;
    if (await this.settingsCommands.handleCommand(name, argument)) return true;
    const handlers: Record<string, () => Promise<unknown>> = {
      voice: () => this.voice.voiceCommand(argument),
      language: () => this.language.command(argument),
      timezone: () => this.timeZoneCommand(argument),
      scheduled: () => this.reportScheduled(),
      plans: () => this.reportPlans(),
      // The pinned status of both lanes, sent again at the bottom and pinned (as the worker's /status)
      status: () => this.pinned.update({ fresh: true }),
      background: () => this.reportBackground(),
      context: () => this.reportContext(),
      agents: () => this.reportAgents(),
      stop: () => this.stopCommand(),
      compact: () => this.compact.handleCommand(argument),
    };
    if (handlers[name]) await handlers[name]();
    else await this.chat.say(this.i18n.t('commands.unknown', { commands: COMMAND_LIST }));
    return true;
  }

  /** A button of these commands (callback data without the f| prefix, parsed); true when it was one. */
  public async handleCallback(messageId: number, parsed: ParsedCallback): Promise<boolean> {
    if (await this.settingsCommands.handleCallback(messageId, parsed)) return true;
    if (await this.compact.handleCallback(messageId, parsed)) return true;
    const { kind, id, value } = parsed;
    if (kind === 'voice') {
      await this.voice.onVoiceButton(messageId, id, value);
      return true;
    }
    if (kind === LANGUAGE_CALLBACK) {
      await this.language.onButton(messageId, id);
      return true;
    }
    if (kind === 'tz') {
      await this.chat.editButtons(messageId);
      if (id === 'z' && isTimeZone(value)) await this.setTimeZone(value, null);
      else await this.chat.say(this.i18n.t('commands.outdated'));
      return true;
    }
    if (kind === 'series') {
      await this.seriesButton(messageId, id, value);
      return true;
    }
    if (kind === 'sch') {
      const task = validTaskId(id);
      if (task) {
        this.logger.info(`scheduled task ${task} cancelled by the owner's button`);
        await this.store.delete(`${SCHEDULED_PREFIX}${task}.json`);
      }
      await this.reportScheduled(messageId);
      return true;
    }
    if (kind === 'plans') {
      await this.sendPlan(Number(id));
      return true;
    }
    if (kind === 'bgs') {
      await this.stopBackgroundTask(messageId, id);
      return true;
    }
    if (kind === 'compact') {
      await this.chat.editButtons(messageId);
      if (id === 'yes') {
        // Its instructions were kept for the button; gone (another sandbox): asked again rather than dropped
        if (value && !this.pendingWorkerCompact.has(value)) {
          await this.chat.say(this.i18n.t('commands.compactOutdated'));
          return true;
        }
        const instructions = value ? (this.pendingWorkerCompact.get(value) ?? '') : '';
        this.pendingWorkerCompact.delete(value);
        // The owner confirmed starting the worker for it (the default start of a hand-over); dev-bot says it starts
        // the worker for the task ("🛠 Long task: starting the worker…"), so nothing more from this lane
        await this.toWorker(
          { text: `/compact${instructions ? ` ${instructions}` : ''}` },
          this.i18n.t('commands.reasonCompact')
        );
      }
      return true;
    }
    return false;
  }
}
