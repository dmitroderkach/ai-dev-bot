/**
 * Recurring scheduled tasks (docs/DEV_WORKER.md, "Scheduled tasks"): the rule of a series and its occurrences. The
 * dev-bot Lambda (modules/stack/lambda/dev_bot.py, `next_occurrence`, `fire_series`) implements the same functions in
 * Python; both are tested against recurrence.vectors.json, so the two cannot drift.
 *
 * Dates and the time are the owner's wall clock in the owner's current working zone (no zone of its own: 09:00 is
 * 09:00 wherever the owner is). Daily at most often. A day 29-31 in a shorter month (and Feb 29 of a yearly rule)
 * falls on the month's last day. A wall-clock time that does not exist or exists twice (DST) maps with the UTC offset
 * in force before the switch (Python's fold=0): 02:30 on a spring-forward day is 03:30, the first of two 02:30s wins.
 * `count` is the number of runs sent (occurrences missed during an outage do not count).
 */
import type {
  FireDecision,
  Frequency,
  NormalizedRule,
  Occurrence,
  RepeatInput,
  RepeatRule,
  ScheduledRecord,
  Weekday,
} from '../types/scheduled';

export const WEEKDAYS: readonly Weekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
export const FREQUENCIES: readonly Frequency[] = ['daily', 'weekly', 'monthly', 'yearly'];
/** Most occurrences looked at for one answer: a daily rule over 50 years. */
const MAX_STEPS = 20000;
const DAY_MS = 86400000;
const MINUTE_MS = 60000;
const MONTHS = 12;
const DAYS_PER_WEEK = 7;
/** 1970-01-01 was a Thursday: the offset that makes day 0 index 3 (Monday = 0). */
const EPOCH_WEEKDAY = 3;
const MAX_INTERVAL = 366;
const MAX_COUNT = 10000;
const LAST_DAY = -1;
const MAX_MONTH_DAY = 31;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 'YYYY-MM-DD' -> days since 1970-01-01, or null. */
export function dayNumber(date: unknown): number | null {
  const match = DATE_RE.exec(String(date ?? ''));
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const ms = Date.UTC(y, m - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d)
    return null;
  return ms / DAY_MS;
}

/** Days since 1970-01-01 -> 'YYYY-MM-DD'. */
export function dateOf(days: number): string {
  return new Date(days * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Monday … 6 = Sunday. */
function weekdayIndex(days: number): number {
  return (((days + EPOCH_WEEKDAY) % DAYS_PER_WEEK) + DAYS_PER_WEEK) % DAYS_PER_WEEK;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Day `day` (1-31 or -1 = last) of month `m` (1-12) of year `y`, clamped to the month's last day. */
function monthDay(y: number, m: number, day: number): number {
  const last = daysInMonth(y, m);
  const d = day === LAST_DAY ? last : Math.min(day, last);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

/** Offset of `zone` from UTC (minutes, east positive) at the instant `ms`. */
export function zoneOffset(zone: string, ms: number): number {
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
      .formatToParts(new Date(ms))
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
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / MINUTE_MS);
}

/**
 * The UTC instant (ms) of wall-clock `time` on local `date` in `zone`, with Python's fold=0: a time in a DST gap or
 * overlap uses the offset in force before the switch.
 */
export function wallToUtc(date: string, time: string, zone: string): number | null {
  const days = dayNumber(date);
  const match = TIME_RE.exec(String(time ?? ''));
  if (days === null || !match) return null;
  const naive = days * DAY_MS + (Number(match[1]) * 60 + Number(match[2])) * MINUTE_MS;
  // The offset before any switch near this time (zones switch at most once in a day)
  const before = zoneOffset(zone, naive - DAY_MS);
  const after = zoneOffset(zone, naive + DAY_MS);
  const valid = [before, after]
    .map((offset) => naive - offset * MINUTE_MS)
    .filter((utc) => zoneOffset(zone, utc) * MINUTE_MS === naive - utc);
  if (valid.length > 0) return Math.min(...valid);
  // In a gap: the offset before the switch
  return naive - before * MINUTE_MS;
}

/** Whether `zone` is a time zone Intl knows. */
export function isZone(zone: unknown): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(zone) });
    return Boolean(zone);
  } catch {
    return false;
  }
}

const isMissing = (value: unknown): boolean => value === undefined || value === null;

/**
 * A rule checked and filled in (`start` given; byWeekday defaults to the start's weekday, byMonthDay to its day), or
 * { error }.
 */
export function normalizeRule(input: unknown): NormalizedRule {
  const rule = (input && typeof input === 'object' ? input : {}) as RepeatInput;
  const freq = String(rule.freq ?? '').toLowerCase() as Frequency;
  if (!FREQUENCIES.includes(freq))
    return { error: `freq must be one of ${FREQUENCIES.join(', ')} (daily at most often)` };
  const interval = isMissing(rule.interval) ? 1 : Number(rule.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > MAX_INTERVAL)
    return { error: 'interval must be a whole number from 1 to 366' };
  const time = String(rule.time ?? '');
  if (!TIME_RE.test(time)) return { error: 'time must be HH:MM (24 h)' };
  const start = String(rule.start ?? '');
  const startDay = dayNumber(start);
  if (startDay === null) return { error: 'start must be a date YYYY-MM-DD' };
  const out: RepeatRule = { freq, interval, time, start };
  if (freq === 'weekly') {
    const days = isMissing(rule.byWeekday) ? [] : rule.byWeekday;
    if (!Array.isArray(days)) return { error: 'byWeekday must be a list like ["MO", "TH"]' };
    const upper = days.map((d) => String(d).toUpperCase() as Weekday);
    if (upper.some((d) => !WEEKDAYS.includes(d)))
      return { error: `byWeekday takes ${WEEKDAYS.join(', ')}` };
    const set = upper.length ? upper : [WEEKDAYS[weekdayIndex(startDay)]];
    out.byWeekday = WEEKDAYS.filter((d) => set.includes(d));
  } else if (!isMissing(rule.byWeekday)) {
    return { error: 'byWeekday is only for weekly rules' };
  }
  if (freq === 'monthly') {
    const day = isMissing(rule.byMonthDay) ? Number(start.slice(8, 10)) : Number(rule.byMonthDay);
    if (!Number.isInteger(day) || !(day === LAST_DAY || (day >= 1 && day <= MAX_MONTH_DAY)))
      return { error: 'byMonthDay must be 1-31 or -1 (the last day)' };
    out.byMonthDay = day;
  } else if (!isMissing(rule.byMonthDay)) {
    return { error: 'byMonthDay is only for monthly rules' };
  }
  if (!isMissing(rule.until) && rule.until !== '') {
    const until = dayNumber(rule.until);
    if (until === null) return { error: 'until must be a date YYYY-MM-DD' };
    if (until < startDay) return { error: 'until is before start' };
    out.until = String(rule.until);
  }
  if (!isMissing(rule.count) && rule.count !== '') {
    const count = Number(rule.count);
    if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT)
      return { error: 'count must be a whole number from 1 to 10000' };
    out.count = count;
  }
  return { rule: out };
}

/** Occurrence dates (days since epoch) of a normalized rule, ascending, from its start up to `until`. */
function* occurrenceDays(rule: RepeatRule): Generator<number> {
  const start = dayNumber(rule.start) as number;
  const until = rule.until ? (dayNumber(rule.until) as number) : Infinity;
  const [sy, sm] = [Number(rule.start.slice(0, 4)), Number(rule.start.slice(5, 7))];
  for (let k = 0; k < MAX_STEPS; k++) {
    let days: number[];
    if (rule.freq === 'daily') {
      days = [start + k * rule.interval];
    } else if (rule.freq === 'weekly') {
      const monday = start - weekdayIndex(start) + DAYS_PER_WEEK * k * rule.interval;
      days = (rule.byWeekday ?? []).map((d) => monday + WEEKDAYS.indexOf(d));
    } else if (rule.freq === 'monthly') {
      const index = sm - 1 + k * rule.interval;
      days = [
        monthDay(sy + Math.floor(index / MONTHS), (index % MONTHS) + 1, rule.byMonthDay as number),
      ];
    } else {
      days = [monthDay(sy + k * rule.interval, sm, Number(rule.start.slice(8, 10)))];
    }
    for (const day of days) {
      if (day < start) continue;
      if (day > until) return;
      yield day;
    }
  }
}

/** Bounds of nextOccurrence. */
export interface OccurrenceQuery {
  afterDate?: string | null;
  notBefore?: number | null;
  zone: string;
  exceptions?: string[];
}

/**
 * The first occurrence after local date `afterDate` (exclusive; null = from the start) and after the instant
 * `notBefore` (ms, exclusive; null = no bound), skipping `exceptions`, in `zone`: { date, at (UTC ISO) } or null when
 * the series has no more.
 */
export function nextOccurrence(
  rule: RepeatRule,
  { afterDate = null, notBefore = null, zone, exceptions = [] }: OccurrenceQuery
): Occurrence | null {
  // An unreadable date compares as day 0 (as the JavaScript original did with null)
  const after = afterDate ? (dayNumber(afterDate) ?? 0) : -Infinity;
  const skip = new Set(exceptions);
  for (const day of occurrenceDays(rule)) {
    if (day <= after) continue;
    const date = dateOf(day);
    if (skip.has(date)) continue;
    const at = wallToUtc(date, rule.time, zone) as number;
    if (notBefore !== null && at <= notBefore) continue;
    return { date, at: isoSeconds(at) };
  }
  return null;
}

/** ISO time without milliseconds ("2026-12-08T08:00:00Z"). */
export function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
}

/**
 * dev-bot's minute tick for one series record, at `now` (ms) in the owner's current `zone`: nothing due (the record
 * possibly re-timed for a changed zone: `changed`), or send it now (`record` is the series after this run, `finished`
 * = delete it instead). Drafts and paused series never fire. A zone different from the one `dueAt` was computed in
 * re-times the next occurrence first: after the last run's date and after `anchorAt`, so a date already run is not run
 * again and an occurrence that became due in the new zone runs once.
 */
export function fireSeries(input: ScheduledRecord, now: number, zone: string): FireDecision {
  let record: ScheduledRecord = { ...input };
  let changed = false;
  if (record.state !== 'active' || !record.repeat) return { fire: false, changed: false, record };
  const rule = record.repeat;
  if (record.dueZone !== zone) {
    const next = nextOccurrence(rule, {
      afterDate: record.lastFiredDate ?? null,
      notBefore: record.anchorAt ? Date.parse(record.anchorAt) : null,
      zone,
      exceptions: record.exceptions ?? [],
    });
    if (!next) return { fire: false, changed: true, finished: true, record };
    record = { ...record, dueAt: next.at, dueDate: next.date, dueZone: zone };
    changed = true;
  }
  if (Date.parse(String(record.dueAt)) > now) return { fire: false, changed, record };
  // Occurrences that came due after this one and are past too: one catch-up run
  let missed = 0;
  let lastFiredDate = record.dueDate as string;
  for (;;) {
    const later = nextOccurrence(rule, {
      afterDate: lastFiredDate,
      zone,
      exceptions: record.exceptions ?? [],
    });
    if (!later || Date.parse(later.at) > now) break;
    missed += 1;
    lastFiredDate = later.date;
  }
  const fired = (record.fired ?? 0) + 1;
  const next = nextOccurrence(rule, {
    afterDate: lastFiredDate,
    notBefore: now,
    zone,
    exceptions: record.exceptions ?? [],
  });
  const finished = !next || (rule.count !== undefined && fired >= rule.count);
  const after: ScheduledRecord = {
    ...record,
    fired,
    lastFiredDate,
    lastFiredAt: isoSeconds(now),
    ...(next ? { dueAt: next.at, dueDate: next.date, dueZone: zone } : {}),
  };
  return { fire: true, missed, finished, changed: true, record: after };
}

const WEEKDAY_SHORT: Record<Weekday, string> = {
  MO: 'пн',
  TU: 'вт',
  WE: 'ср',
  TH: 'чт',
  FR: 'пт',
  SA: 'сб',
  SU: 'нд',
};
const EVERY_WEEKDAY: Record<Weekday, string> = {
  MO: 'щопонеділка',
  TU: 'щовівторка',
  WE: 'щосереди',
  TH: 'щочетверга',
  FR: "щоп'ятниці",
  SA: 'щосуботи',
  SU: 'щонеділі',
};
const PLURAL_TEENS = { MIN: 11, MAX: 14 } as const;
const WORKDAYS = 5;

/** Ukrainian plural: plural(2, ['день', 'дні', 'днів']) -> 'дні'. */
export function plural(n: number, [one, few, many]: readonly [string, string, string]): string {
  const tens = n % 100;
  const units = n % 10;
  if (tens >= PLURAL_TEENS.MIN && tens <= PLURAL_TEENS.MAX) return many;
  if (units === 1) return one;
  if (units >= 2 && units <= 4) return few;
  return many;
}

/** 'YYYY-MM-DD' -> 'DD.MM.YYYY'. */
function dotted(date: string): string {
  return `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}`;
}

/**
 * A normalized rule in the owner's words: "щопонеділка о 09:00", "кожні 3 дні о 08:30", "щомісяця в останній день
 * о 20:00, до 31.12.2027", "щобудня о 08:00, 10 разів".
 */
export function describeRule(rule: RepeatRule): string {
  const n = rule.interval;
  const at = `о ${rule.time}`;
  let head: string;
  if (rule.freq === 'daily') {
    head = n === 1 ? 'щодня' : `кожні ${n} ${plural(n, ['день', 'дні', 'днів'])}`;
  } else if (rule.freq === 'weekly') {
    const days = rule.byWeekday ?? [];
    const weekdays =
      days.length === WORKDAYS && WEEKDAYS.slice(0, WORKDAYS).every((d) => days.includes(d));
    if (n === 1 && weekdays) head = 'щобудня';
    else if (n === 1 && days.length === 1) head = EVERY_WEEKDAY[days[0]];
    else {
      const list = days.map((d) => WEEKDAY_SHORT[d]).join(', ');
      head =
        n === 1
          ? `щотижня: ${list}`
          : `кожні ${n} ${plural(n, ['тиждень', 'тижні', 'тижнів'])}: ${list}`;
    }
  } else if (rule.freq === 'monthly') {
    const day = rule.byMonthDay === LAST_DAY ? 'в останній день' : `${rule.byMonthDay}-го числа`;
    head =
      n === 1
        ? `щомісяця ${day}`
        : `кожні ${n} ${plural(n, ['місяць', 'місяці', 'місяців'])} ${day}`;
  } else {
    const day = `${rule.start.slice(8, 10)}.${rule.start.slice(5, 7)}`;
    head = n === 1 ? `щороку ${day}` : `кожні ${n} ${plural(n, ['рік', 'роки', 'років'])} ${day}`;
  }
  const tail: string[] = [];
  if (rule.until) tail.push(`до ${dotted(rule.until)}`);
  if (rule.count) tail.push(`${rule.count} ${plural(rule.count, ['раз', 'рази', 'разів'])}`);
  return [`${head} ${at}`, ...tail].join(', ');
}

/** Bounds of upcoming. */
export interface UpcomingQuery {
  zone: string;
  notBefore: number | null;
  exceptions?: string[];
  n?: number;
}

/** The next `n` occurrences after the instant `notBefore` (ms) in `zone`, for the confirmation. */
export function upcoming(
  rule: RepeatRule,
  { zone, notBefore, exceptions = [], n = 3 }: UpcomingQuery
): Occurrence[] {
  const out: Occurrence[] = [];
  let afterDate: string | null = null;
  for (let i = 0; i < n; i++) {
    const next = nextOccurrence(rule, { afterDate, notBefore, zone, exceptions });
    if (!next) break;
    out.push(next);
    afterDate = next.date;
  }
  return out;
}
