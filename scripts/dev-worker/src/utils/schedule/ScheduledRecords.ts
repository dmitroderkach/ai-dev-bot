/**
 * Scheduled tasks of the owner (docs/DEV_WORKER.md, "Scheduled tasks"), the records: one per task in the state bucket,
 * `state/scheduled/<id>.json` (types/scheduled.ts), a one-off task or a recurring series. The dev-bot Lambda checks them
 * every minute and sends a due task as the owner's message; a series is rewritten with its next occurrence. One-off
 * tasks: utils/schedule/OneOffTasks.ts; series: utils/schedule/SeriesLifecycle.ts; their texts: utils/schedule/ScheduledText.ts. The reads and
 * conditional writes are services/schedule/ScheduledTaskStore.ts.
 */
import type { RepeatRule, ScheduledRecord } from '../../types/scheduled';

export const SCHEDULED_PREFIX = 'state/scheduled/';
export const DEFAULT_TIME_ZONE = 'Europe/Warsaw';
/** Task ids: the creation time and a random number below this. */
const ID_RANDOM_RANGE = 32768;

const compactStamp = (date: Date): string =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, '');

/** A new task / series id: the creation time `now` and a random number (`random` injectable for tests). */
export function newTaskId(now: number | Date, random: () => number): string {
  return `${compactStamp(new Date(now))}-${Math.floor(random() * ID_RANDOM_RANGE)}`;
}

/** A task id from the model or a command line: the shape newScheduledTask makes, nothing else. */
export function validTaskId(id: unknown): string | null {
  return /^\d{8}T\d{6}-\d{1,5}$/.test(String(id ?? '')) ? String(id) : null;
}

export const isSeries = (record: unknown): record is ScheduledRecord & { repeat: RepeatRule } =>
  Boolean(record && typeof record === 'object' && (record as ScheduledRecord).repeat);

/** The key of a task / series record. */
export const scheduledKey = (id: string): string => `${SCHEDULED_PREFIX}${id}.json`;

/** 'YYYY-MM-DD' of the instant `ms` in `zone`. */
export function localDate(ms: number, zone: string): string {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: zone });
}

/** Counts for the pinned status: one-off tasks and series (drafts not counted). */
export function countScheduled(records: unknown[]): { oneOff: number; series: number } {
  let oneOff = 0;
  let series = 0;
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (isSeries(record)) {
      if (record.state !== 'draft') series += 1;
    } else if ((record as ScheduledRecord).dueAt) oneOff += 1;
  }
  return { oneOff, series };
}
