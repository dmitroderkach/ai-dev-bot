import { inject, injectable } from '../../../di/decorators';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { LimitCancelButton } from '../../../services/limits/LimitCancelButton';
import { ScheduledTaskStore } from '../../../services/schedule/ScheduledTaskStore';
import { SeriesConfirmations } from '../../../services/schedule/SeriesConfirmations';
import type {
  RepeatRule,
  ScheduledRecord,
  SeriesChange,
  SeriesChangeResult,
} from '../../../types/scheduled';
import { describeRule } from '../../../utils/Recurrence';
import {
  scheduledHtml,
  scheduledKeyboard,
  scheduledOrder,
  unskipKeyboard,
} from '../../../utils/schedule/ScheduledKeyboards';
import { isSeries, validTaskId } from '../../../utils/schedule/ScheduledRecords';
import { localWhen } from '../../../utils/schedule/ScheduledText';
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
} from '../../../utils/schedule/SeriesLifecycle';
import { escapeHtml } from '../../../utils/telegram/TelegramFormat';
import { FastLaneWorkerLink } from './FastLaneWorkerLink';

const SERIES_TEXT_MAX = 200;

const errorText = (error: unknown): string => String((error as Error)?.message ?? error);

/**
 * `/scheduled` in the fast lane and its buttons: the one-off tasks and series with cancel buttons (`sch:<id>`), and the
 * series buttons (`series:<id>:<action>`) of a confirmation or of the list. The owner's ✅ is what activates a series or
 * applies a change; writes are conditional, so a record that changed meanwhile is shown again instead of being written
 * over.
 */
@injectable()
export class FastLaneScheduledCommands {
  private readonly logger: Logger;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(LimitCancelButton) private readonly limitCancel: LimitCancelButton,
    @inject(SeriesConfirmations) private readonly confirmations: SeriesConfirmations,
    @inject(FastLaneWorkerLink) private readonly link: FastLaneWorkerLink,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('FastLaneScheduledCommands');
  }

  /** One-off tasks and series (expired drafts left out), in the order /scheduled numbers them. */
  private async scheduledTasks(): Promise<ScheduledRecord[]> {
    const now = Date.now();
    const tasks = (await this.scheduled.readAll()).filter(
      (task) => task.id && (isSeries(task) ? !draftExpired(task, now) : task.dueAt)
    );
    return scheduledOrder(tasks);
  }

  /** The `/scheduled` list (`messageId`: edit that message instead of sending one). */
  public async reportScheduled(messageId?: number): Promise<void> {
    const tasks = await this.scheduledTasks();
    const { timeZone } = (await this.link.settings()).shared;
    const html = scheduledHtml(this.i18n, tasks, timeZone);
    const keyboard = scheduledKeyboard(this.i18n, tasks, { seriesButtons: true, timeZone });
    if (messageId) await this.chat.editHtml(messageId, html, keyboard);
    else await this.chat.sayHtml(html, keyboard);
  }

  /**
   * A cancel button of the list (`sch:<id>`): the task deleted, the list updated; the task of a plan limit's
   * continuation cancels the continuation too (LimitCancelButton).
   */
  public async cancelButton(messageId: number, id: string): Promise<void> {
    const task = validTaskId(id);
    if (task) {
      this.logger.info(`scheduled task ${task} cancelled by the owner's button`);
      await this.limitCancel.cancelFromScheduled(task);
      await this.scheduled.remove(task);
    }
    await this.reportScheduled(messageId);
  }

  /**
   * A series button (`series:<id>:<action>`): from a confirmation (ok / no / upd-ok / upd-no: the owner's ✅ is what
   * activates a series or applies a change) or from /scheduled (pause / resume / skip / unskip / del). Conditional
   * writes: a record that changed meanwhile is shown again instead of being written over.
   */
  public async seriesButton(messageId: number, id: string, value: string): Promise<void> {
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
      if (await this.confirmations.announce(taskId)) return;
      return this.reportScheduled(messageId);
    }
    const { timeZone } = (await this.link.settings()).shared;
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
      if (fromConfirmation && (await this.confirmations.announce(taskId))) return;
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
}
