/**
 * Scheduled tasks of the owner (docs/DEV_WORKER.md, "Scheduled tasks"), the pure part: one record per task in the
 * state bucket, `state/scheduled/<id>.json` (types/scheduled.ts). The dev-bot Lambda checks them every minute and sends
 * a due task as the owner's message; a series is rewritten with its next occurrence.
 *
 * A series is created as a draft and runs only after the owner's ✅ button; a change of its text or rule waits for the
 * same button as `pending`. Pausing, resuming, skipping one occurrence and cancelling only reduce what runs. The reads
 * and conditional writes are services/ScheduledTaskStore.ts.
 */
import { createHash } from 'node:crypto';
import type { RepeatRule, ScheduledRecord, SeriesChange, NormalizedRule } from '../types/scheduled';
import {
  describeRule,
  isoSeconds,
  nextOccurrence,
  normalizeRule,
  upcoming,
  wallToUtc,
} from './Recurrence';

export const SCHEDULED_PREFIX = 'state/scheduled/';
export const DEFAULT_TIME_ZONE = 'Europe/Warsaw';
/** At most this many series (drafts, active and paused) at once: a guard against runaway cost. */
export const MAX_SERIES = 20;
/** A draft the owner did not confirm is dropped after a day (dev-bot's tick; the lists skip it). */
export const DRAFT_TTL_MS = 24 * 3600 * 1000;
const MINUTE_MS = 60000;
/** Task ids: the creation time and a random number below this. */
const ID_RANDOM_RANGE = 32768;
const VERSION_CHARS = 10;
const TEXT_LINE_MAX = 300;
const TEXT_MODEL_MAX = 200;
const TEXT_CONFIRM_MAX = 1500;

/** Offset of `zone` from UTC (minutes, east positive) at the instant `date`. */
function zoneOffsetMinutes(zone: string, date: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value])
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  return Math.round((asUtc - date.getTime()) / MINUTE_MS);
}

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
  let utc = naive - zoneOffsetMinutes(zone, new Date(naive)) * MINUTE_MS;
  utc = naive - zoneOffsetMinutes(zone, new Date(utc)) * MINUTE_MS;
  return new Date(utc);
}

const compactStamp = (date: Date): string =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, '');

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
  const id = `${compactStamp(now)}-${Math.floor(random() * ID_RANDOM_RANGE)}`;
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

/** A task id from the model or a command line: the shape newScheduledTask makes, nothing else. */
export function validTaskId(id: unknown): string | null {
  return /^\d{8}T\d{6}-\d{1,5}$/.test(String(id ?? '')) ? String(id) : null;
}

/** One line per task for the chat / the CLI: id, due time in UTC and local, text. */
export function describeTask(task: ScheduledRecord): string {
  const local = new Date(String(task.dueAt)).toLocaleString('uk-UA', { timeZone: task.timeZone });
  const text = String(task.text).replace(/\n/g, ' ').slice(0, TEXT_MODEL_MAX);
  return `${task.id}\t${task.dueAt}\t${local} ${task.timeZone}\t${text}`;
}

// ---------------------------------------------------------------------------------------------- recurring series

export const isSeries = (record: unknown): record is ScheduledRecord & { repeat: RepeatRule } =>
  Boolean(record && typeof record === 'object' && (record as ScheduledRecord).repeat);

/** The key of a task / series record. */
export const scheduledKey = (id: string): string => `${SCHEDULED_PREFIX}${id}.json`;

/** 'YYYY-MM-DD' of the instant `ms` in `zone`. */
export function localDate(ms: number, zone: string): string {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: zone });
}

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

function newId(now: number, random: () => number): string {
  return `${compactStamp(new Date(now))}-${Math.floor(random() * ID_RANDOM_RANGE)}`;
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
      id: newId(now, random),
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

/** A local date and time for the owner: "пн, 08.12, 09:00". */
export function localWhen(iso: string, zone: string): string {
  return new Date(iso).toLocaleString('uk-UA', {
    timeZone: zone,
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** 'YYYY-MM-DD' -> 'DD.MM' for the owner's lists. */
function shortDate(date: string): string {
  return `${date.slice(8, 10)}.${date.slice(5, 7)}`;
}

const STATE_WORDS: Record<string, string | null> = {
  draft: 'чернетка, чекає ✅',
  paused: 'на паузі',
  active: null,
};

/** One line of a series for the owner (/scheduled): "🔁 щопонеділка о 09:00 — text, наступний пн, 08.12, 09:00". */
export function seriesLine(
  record: ScheduledRecord,
  zone: string,
  now: number = Date.now()
): string {
  const text = String(record.text).replace(/\n/g, ' ').slice(0, TEXT_LINE_MAX);
  const state = STATE_WORDS[String(record.state)];
  const next =
    record.state === 'active' && record.dueAt ? `, наступний ${localWhen(record.dueAt, zone)}` : '';
  const change = record.pending ? ' (зміна чекає ✅)' : '';
  const ahead = skippedAhead(record, now, zone);
  const skipped = ahead.length ? `, пропущено: ${ahead.map(shortDate).join(', ')}` : '';
  return `🔁 ${describeRule(record.repeat as RepeatRule)} — ${text}${next}${skipped}${state ? ` (${state})` : ''}${change}`;
}

/** One line of a series for the model / the CLI. */
export function describeSeries(
  record: ScheduledRecord,
  zone: string,
  now: number = Date.now()
): string {
  const next =
    record.dueAt && record.state === 'active'
      ? `next ${record.dueAt} (${localWhen(record.dueAt, zone)} ${zone})`
      : 'no next run';
  const pending = record.pending ? `\tpending change: ${JSON.stringify(record.pending)}` : '';
  const ahead = skippedAhead(record, now, zone);
  const skipped = ahead.length ? `\tskipped ahead (can be brought back): ${ahead.join(', ')}` : '';
  const text = String(record.text).replace(/\n/g, ' ').slice(0, TEXT_MODEL_MAX);
  return `${record.id}\tseries\t${record.state}\t${describeRule(record.repeat as RepeatRule)}\t${next}\truns ${record.fired ?? 0}\t${text}${skipped}${pending}`;
}

/**
 * The confirmation the owner gets for a draft or a pending change (plain text): the rule in words, the next 3 dates,
 * the task, what each occurrence does, and a warning when the turn that wrote it read web or log text.
 */
export function confirmationText(
  record: ScheduledRecord,
  { zone, now = Date.now(), tainted = false }: { zone: string; now?: number; tainted?: boolean }
): string {
  const update = Boolean(record.pending);
  const rule = (
    update && record.pending?.repeat ? record.pending.repeat : record.repeat
  ) as RepeatRule;
  const text = update && record.pending?.text ? record.pending.text : record.text;
  const dates = upcoming(rule, { zone, notBefore: now, exceptions: record.exceptions ?? [] }).map(
    (o) => localWhen(o.at, zone)
  );
  return [
    update ? '🔁 Змінити регулярну задачу?' : '🔁 Нова регулярна задача (чернетка)',
    `Правило: ${describeRule(rule)} (${zone})`,
    `Найближчі: ${dates.join('; ') || 'немає'}`,
    `Задача: ${String(text).slice(0, TEXT_CONFIRM_MAX)}`,
    ...(update
      ? [
          `Було: ${describeRule(record.repeat as RepeatRule)} — ${String(record.text).slice(0, TEXT_LINE_MAX)}`,
        ]
      : []),
    'Кожен повтор приходить як твоє повідомлення; якщо це робота для воркера, кожен повтор запускає воркера.',
    ...(tainted || seriesUntrusted(record)
      ? ['⚠️ Цей хід читав веб / логи: перевір, що це справді твоє прохання.']
      : []),
    update
      ? 'Зміна діє лише після ✅.'
      : 'Серія запрацює лише після ✅ Створити (чернетка зникне за добу).',
  ].join('\n');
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

/** Series counted against MAX_SERIES (drafts not yet expired, active, paused). */
export function seriesInUse(records: ScheduledRecord[], now: number): number {
  return records.filter((record) => isSeries(record) && !draftExpired(record, now)).length;
}
