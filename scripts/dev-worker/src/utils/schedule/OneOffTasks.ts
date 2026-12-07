/** One-off scheduled tasks: a local wall-clock time in the owner's zone, a new task record, its line for the model. */
import type { Translator } from '../../i18n/Translator';
import type { ScheduledRecord } from '../../types/scheduled';
import { zoneOffset } from '../Recurrence';
import { DEFAULT_TIME_ZONE, newTaskId } from './ScheduledRecords';

const MINUTE_MS = 60000;
const TEXT_MODEL_MAX = 200;

/**
 * The UTC instant of a local wall-clock time "YYYY-MM-DD HH:MM" in `zone` (daylight saving time included), or null
 * for a malformed time or zone.
 */
export function localToUtc(when: unknown, zone: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(String(when ?? '').trim());
  if (!match) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    return null;
  }
  const [y, mo, d, h, mi] = match.slice(1).map(Number);
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  // Two passes: the offset at the guessed instant can differ around a DST switch
  let utc = naive - zoneOffset(zone, naive) * MINUTE_MS;
  utc = naive - zoneOffset(zone, utc) * MINUTE_MS;
  return new Date(utc);
}

/** What a new one-off task needs. */
export interface NewTaskInput {
  when?: unknown;
  text?: unknown;
  zone?: string;
}

/**
 * A new one-off task record, or { error } (malformed time / zone, not in the future, empty text). `random` and `now`
 * are injectable for tests.
 */
export function newScheduledTask(
  { when, text, zone }: NewTaskInput,
  { now = new Date(), random = Math.random }: { now?: Date; random?: () => number } = {}
): { task?: ScheduledRecord; error?: string } {
  const timeZone = zone || DEFAULT_TIME_ZONE;
  const body = String(text ?? '').trim();
  if (!body) return { error: 'empty task text' };
  const due = localToUtc(when, timeZone);
  if (!due)
    return {
      error: `invalid time "${String(when)}" or time zone "${timeZone}" (expected YYYY-MM-DD HH:MM)`,
    };
  if (due.getTime() <= now.getTime())
    return { error: `${String(when)} (${timeZone}) is not in the future` };
  const id = newTaskId(now, random);
  return {
    task: {
      id,
      dueAt: due.toISOString().replace(/\.\d+Z$/, 'Z'),
      timeZone,
      text: body,
      createdAt: now.toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };
}

/** One line per task for the model / the CLI: id, due time in UTC and local (the chat language's format), text. */
export function describeTask(i18n: Translator, task: ScheduledRecord): string {
  const local = new Date(String(task.dueAt)).toLocaleString(i18n.locale, {
    timeZone: task.timeZone,
  });
  const text = String(task.text).replace(/\n/g, ' ').slice(0, TEXT_MODEL_MAX);
  return `${task.id}\t${task.dueAt}\t${local} ${task.timeZone}\t${text}`;
}
