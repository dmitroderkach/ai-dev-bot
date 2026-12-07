/**
 * Recurring series of scheduled tasks, the pure part of their lifecycle. A series is created as a draft and runs only
 * after the owner's ✅ button; a change of its text or rule waits for the same button as `pending`. Pausing, resuming,
 * skipping one occurrence and cancelling only reduce what runs.
 */
import { createHash } from 'node:crypto';
import type {
  NormalizedRule,
  RepeatRule,
  ScheduledRecord,
  SeriesChange,
} from '../../types/scheduled';
import { isoSeconds, nextOccurrence, normalizeRule, wallToUtc } from '../Recurrence';
import { DEFAULT_TIME_ZONE, isSeries, localDate, newTaskId } from './ScheduledRecords';

const VERSION_CHARS = 10;

/** At most this many series (drafts, active and paused) at once: a guard against runaway cost. */
export const MAX_SERIES = 20;

/** A draft the owner did not confirm is dropped after a day (dev-bot's tick; the lists skip it). */
export const DRAFT_TTL_MS = 24 * 3600 * 1000;

/** A draft older than DRAFT_TTL_MS (dropped by dev-bot; never shown or confirmed). */
export function draftExpired(record: ScheduledRecord | null | undefined, now: number): boolean {
  return record?.state === 'draft' && now - Date.parse(String(record.createdAt)) > DRAFT_TTL_MS;
}

/**
 * What a confirmation asks the owner to approve (a pending change's text and rule, else the draft's), as a short hash.
 * The confirmation's ✅ / ✖️ carry it, and a press applies only when the record still hashes the same.
 */
export function seriesVersion(record: ScheduledRecord | null | undefined): string {
  const shown: { text?: string; repeat?: RepeatRule } = record?.pending ?? record ?? {};
  return createHash('sha256')
    .update(JSON.stringify({ text: shown.text ?? null, repeat: shown.repeat ?? null }))
    .digest('hex')
    .slice(0, VERSION_CHARS);
}

/** The record says the turn that wrote its draft or its pending change read web or log text. */
export function seriesUntrusted(record: ScheduledRecord | null | undefined): boolean {
  return Boolean(record?.pending ? record.pending.untrusted : record?.untrusted);
}

/**
 * A rule from the model's or the CLI's input: `start` defaults to today in `zone`; the normalization dev-bot expects.
 */
export function seriesRule(input: unknown, now: number, zone: string): NormalizedRule {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { error: 'repeat must be an object' };
  const clean = Object.fromEntries(
    Object.entries(input).filter(
      ([, value]) => value !== undefined && value !== null && value !== ''
    )
  );
  return normalizeRule({ ...clean, start: clean.start || localDate(now, zone) });
}

/** What a new series needs. */
export interface NewSeriesInput {
  repeat?: unknown;
  text?: unknown;
}

/**
 * A new series as a draft (it runs only after the owner's ✅): { record } or { error } (bad rule, empty text, no
 * occurrence after now).
 */
export function newSeriesDraft(
  { repeat, text }: NewSeriesInput,
  {
    now = Date.now(),
    zone = DEFAULT_TIME_ZONE,
    random = Math.random,
  }: { now?: number; zone?: string; random?: () => number } = {}
): { record?: ScheduledRecord; error?: string } {
  const body = String(text ?? '').trim();
  if (!body) return { error: 'empty task text' };
  const { rule, error } = seriesRule(repeat, now, zone);
  if (error !== undefined) return { error };
  if (!nextOccurrence(rule, { notBefore: now, zone }))
    return { error: 'the rule has no occurrence after now (check start / until)' };
  return {
    record: {
      id: newTaskId(now, random),
      text: body,
      createdAt: isoSeconds(now),
      state: 'draft',
      repeat: rule,
      exceptions: [],
      fired: 0,
    },
  };
}

/** The next occurrence after the last run and after `now`, set as dueAt / dueDate / dueZone; or { error }. */
function retimed(
  record: ScheduledRecord,
  now: number,
  zone: string,
  extra: Partial<ScheduledRecord> = {}
): SeriesChange {
  const next = nextOccurrence(record.repeat as RepeatRule, {
    afterDate: record.lastFiredDate ?? null,
    notBefore: now,
    zone,
    exceptions: record.exceptions ?? [],
  });
  if (!next) return { error: 'the series has no more occurrences' };
  return { record: { ...record, ...extra, dueAt: next.at, dueDate: next.date, dueZone: zone } };
}

/** The owner's ✅ on a draft: active from now on (the first occurrence after now). */
export function activateSeries(record: ScheduledRecord, now: number, zone: string): SeriesChange {
  if (!isSeries(record)) return { error: 'not a series' };
  if (record.state !== 'draft') return { error: 'the series is no longer a draft' };
  return retimed(record, now, zone, { state: 'active', anchorAt: isoSeconds(now) });
}

export function pauseSeries(record: ScheduledRecord | null | undefined): SeriesChange {
  if (record?.state !== 'active') return { error: 'only an active series can be paused' };
  return { record: { ...record, state: 'paused' } };
}

/** A paused series runs again: the next occurrence after now (the ones during the pause are not caught up). */
export function resumeSeries(
  record: ScheduledRecord | null | undefined,
  now: number,
  zone: string
): SeriesChange {
  if (record?.state !== 'paused') return { error: 'only a paused series can be resumed' };
  return retimed(record, now, zone, { state: 'active', anchorAt: isoSeconds(now) });
}

/**
 * Skip the next occurrence only (an exception for its date): { record, skipped }, or { finished: true, record } when
 * no occurrence is left after it (the caller removes the series).
 */
export function skipNext(
  record: ScheduledRecord | null | undefined,
  now: number,
  zone: string
): SeriesChange {
  if (record?.state !== 'active' || !record.dueDate)
    return { error: 'only an active series has a next occurrence to skip' };
  const skipped: ScheduledRecord = {
    ...record,
    exceptions: [...new Set([...(record.exceptions ?? []), record.dueDate])],
  };
  const out = retimed(skipped, now, zone);
  if (out.error) return { finished: true, record: skipped, skipped: record.dueDate };
  return { ...out, skipped: record.dueDate };
}

/**
 * The skipped dates of a series whose occurrence is still ahead of `now` (its wall-clock time in `zone`), ascending:
 * the ones that can be brought back.
 */
export function skippedAhead(record: ScheduledRecord, now: number, zone: string): string[] {
  if (!isSeries(record)) return [];
  return [...new Set(record.exceptions ?? [])]
    .filter((date) => {
      const at = wallToUtc(date, record.repeat.time, zone);
      return at !== null && at > now;
    })
    .sort();
}

/**
 * Bring back a skipped occurrence: `date` ('YYYY-MM-DD') or, without it, the nearest skipped one still ahead. Its date
 * leaves `exceptions`; an active series is re-timed from now. A skipped date already past is not run late.
 */
export function unskipSeries(
  record: ScheduledRecord,
  { date }: { date?: string } = {},
  now: number,
  zone: string
): SeriesChange {
  if (!isSeries(record)) return { error: 'not a series' };
  const exceptions = record.exceptions ?? [];
  const ahead = skippedAhead(record, now, zone);
  const target = date ? String(date).trim() : ahead[0];
  if (!target)
    return {
      error: exceptions.length
        ? 'every skipped occurrence is already past (past runs are not caught up)'
        : 'no occurrence of this series is skipped',
    };
  if (!exceptions.includes(target))
    return { error: `${target} is not a skipped date of this series` };
  if (!ahead.includes(target))
    return { error: `${target} is already past (past runs are not caught up)` };
  const back: ScheduledRecord = { ...record, exceptions: exceptions.filter((d) => d !== target) };
  if (record.state !== 'active') return { record: back, restored: target };
  const out = retimed(back, now, zone);
  return out.error ? out : { ...out, restored: target };
}

/**
 * A change of the text and / or the rule, kept as `pending` until the owner's button (the series runs as before
 * meanwhile). `repeat` may be partial: its fields replace the current rule's (a new freq drops the old weekdays and
 * day of month).
 */
export function updateSeries(
  record: ScheduledRecord,
  { text, repeat }: { text?: unknown; repeat?: unknown } = {},
  now: number,
  zone: string
): SeriesChange {
  if (!isSeries(record)) return { error: 'not a series' };
  const pending: { text?: string; repeat?: RepeatRule } = {};
  if (text !== undefined && text !== null && text !== '') {
    const body = String(text).trim();
    if (!body) return { error: 'empty task text' };
    pending.text = body;
  }
  if (repeat && typeof repeat === 'object' && Object.keys(repeat).length) {
    const base: Partial<RepeatRule> = { ...record.repeat };
    const change = repeat as Partial<RepeatRule>;
    if (change.freq && change.freq !== base.freq) {
      delete base.byWeekday;
      delete base.byMonthDay;
    }
    const { rule, error } = seriesRule({ ...base, ...change }, now, zone);
    if (error !== undefined) return { error };
    if (!nextOccurrence(rule, { notBefore: now, zone, exceptions: record.exceptions ?? [] }))
      return { error: 'the new rule has no occurrence after now' };
    pending.repeat = rule;
  }
  if (!Object.keys(pending).length) return { error: 'nothing to change (text or repeat)' };
  if (record.state === 'draft') {
    // A draft is not running yet: changed in place and confirmed anew (its ✅ carries the version shown)
    const changed: ScheduledRecord = { ...record, ...pending };
    delete changed.announcedAt;
    delete changed.untrusted;
    delete changed.pending;
    return { record: changed };
  }
  return { record: { ...record, pending: { ...pending, at: isoSeconds(now) } } };
}

/** The owner's ✅ on a pending change: applied; an active series is re-timed from now. */
export function confirmUpdate(
  record: ScheduledRecord | null | undefined,
  now: number,
  zone: string
): SeriesChange {
  if (!record?.pending) return { error: 'no change waits for confirmation' };
  const { pending, ...rest } = record;
  const applied: ScheduledRecord = {
    ...rest,
    ...(pending.text ? { text: pending.text } : {}),
    ...(pending.repeat ? { repeat: pending.repeat } : {}),
  };
  if (applied.state !== 'active') return { record: applied };
  return retimed(applied, now, zone, { anchorAt: isoSeconds(now) });
}

/** The owner's ✖️ on a pending change: the series stays as it was. */
export function dropUpdate(record: ScheduledRecord | null | undefined): SeriesChange {
  if (!record?.pending) return { error: 'no change waits for confirmation' };
  const rest = { ...record };
  delete rest.pending;
  return { record: rest };
}

/**
 * The owner changed the working time zone: an active series' next occurrence in the new zone, after its last run's
 * date and its anchor, as dev-bot re-times it. null when there is nothing to do.
 */
export function retimeForZone(
  record: ScheduledRecord | null | undefined,
  zone: string
): ScheduledRecord | null {
  if (record?.state !== 'active' || record.dueZone === zone || !record.repeat) return null;
  const next = nextOccurrence(record.repeat, {
    afterDate: record.lastFiredDate ?? null,
    notBefore: record.anchorAt ? Date.parse(record.anchorAt) : null,
    zone,
    exceptions: record.exceptions ?? [],
  });
  if (!next) return null;
  return { ...record, dueAt: next.at, dueDate: next.date, dueZone: zone };
}

/** Series counted against MAX_SERIES (drafts not yet expired, active, paused). */
export function seriesInUse(records: ScheduledRecord[], now: number): number {
  return records.filter((record) => isSeries(record) && !draftExpired(record, now)).length;
}
