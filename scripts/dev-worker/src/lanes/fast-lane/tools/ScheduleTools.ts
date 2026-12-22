import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { Clock } from '../../../core/Clock';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { ScheduledTaskStore } from '../../../services/schedule/ScheduledTaskStore';
import { SeriesConfirmations } from '../../../services/schedule/SeriesConfirmations';
import { TaintGate } from '../../../services/TaintGate';
import type { RepeatRule, ScheduledRecord } from '../../../types/scheduled';
import { describeTask, newScheduledTask } from '../../../utils/schedule/OneOffTasks';
import { describeRule } from '../../../utils/Recurrence';
import {
  isSeries,
  SCHEDULED_PREFIX,
  scheduledKey,
  validTaskId,
} from '../../../utils/schedule/ScheduledRecords';
import { describeSeries, localWhen } from '../../../utils/schedule/ScheduledText';
import {
  draftExpired,
  MAX_SERIES,
  newSeriesDraft,
  pauseSeries,
  resumeSeries,
  seriesInUse,
  skipNext,
  unskipSeries,
  updateSeries,
} from '../../../utils/schedule/SeriesLifecycle';
import { listPage } from '../../../utils/fast-lane/TextPages';
import { LIMITS } from '../../../utils/fast-lane/ToolGuards';

/**
 * The fast lane's scheduled-task tools (the MCP server of FastLaneTools calls them): the owner's one-off tasks and
 * recurring series in the state bucket. A series is written as a draft, and a change of one is kept as pending: the
 * owner gets the confirmation with ✅ / ✖️ (SeriesConfirmations) and only the owner's ✅ makes it run.
 */
@injectable()
export class ScheduleTools {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(SeriesConfirmations) private readonly confirmations: SeriesConfirmations,
    @inject(TaintGate) private readonly taint: TaintGate,
    @inject(Clock) private readonly clock: Clock,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ScheduleTools');
  }

  private now(): number {
    return this.clock.now();
  }

  /** The owner's working time zone, read fresh (the other lane may have changed it). */
  private ownerZone(): Promise<string> {
    return this.confirmations.timeZone();
  }

  private announceSeries(id: string): Promise<boolean> {
    return this.confirmations
      .announce(id, { tainted: this.taint.tainted() })
      .catch((error: unknown) => {
        this.logger.warn(`series ${id}: confirmation not sent`, { error });
        return false;
      });
  }

  /**
   * A one-off scheduled task ("YYYY-MM-DD HH:MM" in the owner's working time zone, or the given zone), or with
   * `repeat` a recurring series: written as a draft, and the owner gets the confirmation with ✅ / ✖️; it runs only
   * after the owner's ✅.
   */
  public async scheduleAdd({
    when,
    text,
    zone,
    repeat,
  }: {
    when?: string;
    text?: string;
    zone?: string;
    repeat?: Record<string, unknown>;
  }): Promise<string> {
    const owner = await this.ownerZone();
    if (repeat) {
      const records = await this.scheduled.readAll();
      if (seriesInUse(records, this.now()) >= MAX_SERIES)
        return `Not created: the owner already has ${MAX_SERIES} series (the limit); cancel one first.`;
      const { record, error } = newSeriesDraft({ repeat, text }, { now: this.now(), zone: owner });
      if (error || !record) return `Not created: ${error}.`;
      await this.store.put(scheduledKey(record.id), JSON.stringify(record));
      const shown = await this.announceSeries(record.id);
      return (
        `Draft series ${record.id}: ${describeRule(this.i18n, record.repeat as RepeatRule)} (${owner}). ` +
        (shown
          ? 'The owner got the confirmation with the rule, the next dates and the buttons ✅ / ✖️; it runs only after ✅ (the draft is dropped after a day). Tell the owner in one line to check it and press ✅; do not repeat the rule at length.'
          : 'The confirmation could not be sent now: the owner can confirm it in /scheduled (✅).')
      );
    }
    const { task, error } = newScheduledTask({ when, text, zone: zone || owner });
    if (error || !task) return `Not scheduled: ${error}.`;
    await this.store.put(`${SCHEDULED_PREFIX}${task.id}.json`, JSON.stringify(task));
    return `Scheduled ${task.id}: ${describeTask(this.i18n, task)}`;
  }

  /** The owner's tasks and series, LIST_ITEMS a page (`offset`: how many to skip). */
  public async scheduleList({ offset }: { offset?: number } = {}): Promise<string> {
    const records = await this.scheduled.readAll();
    const zone = await this.ownerZone();
    const shown = records.filter((record) =>
      isSeries(record) ? !draftExpired(record, this.now()) : record.dueAt
    );
    if (!shown.length) return 'No scheduled tasks.';
    const lines = shown.map((record) =>
      isSeries(record)
        ? describeSeries(this.i18n, record, zone, this.now())
        : describeTask(this.i18n, record)
    );
    return listPage(lines, { what: 'scheduled tasks', offset, perPage: LIMITS.LIST_ITEMS });
  }

  /** Cancel a one-off task or a whole series. */
  public async scheduleCancel({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    if (!(await this.store.get(`${SCHEDULED_PREFIX}${task}.json`)))
      return `No scheduled task ${task}.`;
    await this.store.delete(`${SCHEDULED_PREFIX}${task}.json`);
    return `Cancelled ${task}.`;
  }

  /** A change of a series' text and / or rule: kept as pending, and the owner gets ✅ / ✖️ to apply or drop it. */
  public async scheduleUpdate({
    id,
    text,
    repeat,
  }: {
    id?: string;
    text?: string;
    repeat?: Record<string, unknown>;
  }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) =>
      updateSeries(record, { text, repeat }, this.now(), zone)
    );
    if (result.error) return `Not changed: ${result.error}.`;
    const shown = await this.announceSeries(task);
    return shown
      ? `The change of ${task} waits for the owner's ✅ (sent with the new rule and dates); the series runs as before until then.`
      : `The change of ${task} waits for the owner's ✅ in /scheduled (the confirmation could not be sent now).`;
  }

  /** Skip the next occurrence of a series only. */
  public async scheduleSkip({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) => {
      const out = skipNext(record, this.now(), zone);
      return out.finished ? { ...out, delete: true } : out;
    });
    if (result.error) return `Not skipped: ${result.error}.`;
    if (result.deleted)
      return `Skipped ${result.skipped}; no occurrence was left, so the series was removed.`;
    const dueAt = String(result.record?.dueAt);
    return `Skipped ${result.skipped}; next ${dueAt} (${localWhen(this.i18n, dueAt, zone)} ${zone}).`;
  }

  /** Bring back a skipped occurrence: `date` (YYYY-MM-DD) or the nearest skipped one still ahead. */
  public async scheduleUnskip({ id, date }: { id?: string; date?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) =>
      unskipSeries(record, { date }, this.now(), zone)
    );
    if (result.error) return `Not brought back: ${result.error}.`;
    const record = result.record as ScheduledRecord;
    const next =
      record.state === 'active' && record.dueAt
        ? `; next ${record.dueAt} (${localWhen(this.i18n, record.dueAt, zone)} ${zone})`
        : ` (the series is ${record.state}: it runs once resumed)`;
    return `Brought back ${result.restored}${next}.`;
  }

  public async schedulePause({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const result = await this.scheduled.changeSeries(task, (record) => pauseSeries(record));
    return result.error ? `Not paused: ${result.error}.` : `Paused ${task}.`;
  }

  public async scheduleResume({ id }: { id?: string }): Promise<string> {
    const task = validTaskId(id);
    if (!task) return 'Invalid task id.';
    const zone = await this.ownerZone();
    const result = await this.scheduled.changeSeries(task, (record) =>
      resumeSeries(record, this.now(), zone)
    );
    if (result.error) return `Not resumed: ${result.error}.`;
    const dueAt = String(result.record?.dueAt);
    return `Resumed ${task}; next ${dueAt} (${localWhen(this.i18n, dueAt, zone)} ${zone}).`;
  }
}
