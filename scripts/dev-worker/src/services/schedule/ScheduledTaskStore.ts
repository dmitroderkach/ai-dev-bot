import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { StateConflictError } from '../../errors/StateConflictError';
import type { ScheduledRecord, SeriesChange, SeriesChangeResult } from '../../types/scheduled';
import { isSeries, SCHEDULED_PREFIX, scheduledKey } from '../../utils/schedule/ScheduledRecords';
import { retimeForZone } from '../../utils/schedule/SeriesLifecycle';

/**
 * The owner's scheduled task records in the state bucket (state/scheduled/, utils/schedule/ScheduledRecords.ts): read them all,
 * change one series with a conditional write (dev-bot and the other lane write them too), re-time every active series
 * for a new working time zone.
 */
@injectable()
export class ScheduledTaskStore {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ScheduledTaskStore');
  }

  /** A new one-off task (utils/schedule/OneOffTasks.ts): dev-bot sends it as the owner's message at its time. */
  public async add(task: ScheduledRecord): Promise<void> {
    await this.store.put(scheduledKey(task.id), JSON.stringify(task), { ifNoneMatch: '*' });
  }

  /**
   * A task removed (it is not sent any more): /scheduled's cancel button and the limit continuation's; one already gone
   * (sent by dev-bot, removed by the other lane) is no failure.
   */
  public async remove(id: string): Promise<void> {
    await this.store.delete(scheduledKey(id));
  }

  /**
   * A one-off task made due at `dueAt` (ISO): dev-bot sends it within a minute. A task already gone (sent, removed) is
   * left so (a conditional write: nothing is written over a change of the other lane's).
   */
  public async makeDue(id: string, dueAt: string): Promise<void> {
    await this.store.update(scheduledKey(id), (text) =>
      text ? JSON.stringify({ ...(JSON.parse(text) as ScheduledRecord), dueAt }) : null
    );
  }

  /** All records of state/scheduled/ (unreadable ones skipped and logged), one-off and series. */
  public async readAll(): Promise<ScheduledRecord[]> {
    const records: ScheduledRecord[] = [];
    const keys = (await this.store.list(SCHEDULED_PREFIX)).filter((key) => key.endsWith('.json'));
    for (const key of keys) {
      try {
        const record = JSON.parse((await this.store.get(key)) ?? 'null') as unknown;
        if (record && typeof record === 'object') records.push(record as ScheduledRecord);
      } catch (error) {
        this.logger.warn(`scheduled task ${key} unreadable`, { error });
      }
    }
    return records;
  }

  /**
   * Read-modify-write of one series with a conditional write: `change(record)` returns { record } (written),
   * { delete: true }, or { error }. A record changed meanwhile gives { conflict: true, error }: nothing is written. The
   * result also carries `before` (the record read).
   */
  public async changeSeries(
    id: string,
    change: (record: ScheduledRecord) => SeriesChange
  ): Promise<SeriesChangeResult> {
    const key = scheduledKey(id);
    const current = await this.store.getObject(key);
    if (!current) return { error: `no scheduled task ${id}` };
    let record: ScheduledRecord;
    try {
      record = JSON.parse(current.text) as ScheduledRecord;
    } catch {
      return { error: `scheduled task ${id} is unreadable` };
    }
    if (!isSeries(record)) return { error: `${id} is a one-off task, not a series` };
    const out = change(record);
    if (!out || out.error)
      return { ...out, error: out?.error ?? 'nothing changed', before: record };
    if (out.delete) {
      await this.store.delete(key);
      return { ...out, deleted: true, before: record };
    }
    try {
      await this.store.put(key, JSON.stringify(out.record), { ifMatch: current.etag });
    } catch (error) {
      if (error instanceof StateConflictError)
        return { conflict: true, error: 'the series changed meanwhile, try again', before: record };
      throw error;
    }
    return { ...out, before: record };
  }

  /**
   * The owner changed the working time zone: every active series' next run moves to the new zone at once (dev-bot
   * also re-times a series whose zone differs, should a write here fail). Returns how many moved.
   */
  public async retimeAll(zone: string): Promise<number> {
    let moved = 0;
    let records: ScheduledRecord[] = [];
    try {
      records = await this.readAll();
    } catch (error) {
      // dev-bot's tick re-times them anyway: the new zone is saved, only the immediate move is lost
      this.logger.warn('scheduled tasks unreadable', { error });
    }
    for (const record of records.filter((item) => isSeries(item) && item.state === 'active')) {
      let result: SeriesChangeResult;
      try {
        result = await this.changeSeries(record.id, (current) => {
          const next = retimeForZone(current, zone);
          return next ? { record: next } : { error: 'unchanged' };
        });
      } catch (error) {
        result = { error: String((error as Error)?.message ?? error) };
      }
      if (result.record) moved += 1;
      else if (result.error !== 'unchanged')
        this.logger.warn(`series ${record.id} not re-timed: ${result.error}`);
    }
    return moved;
  }
}
