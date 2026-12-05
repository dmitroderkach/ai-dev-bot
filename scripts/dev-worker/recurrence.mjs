/**
 * Recurring scheduled tasks (docs/DEV_WORKER.md, "Scheduled tasks"; plan 2026-12-02 "Recurring scheduled tasks"):
 * the rule of a series and its occurrences. The dev-bot Lambda (terraform/lambda/dev_bot.py, `next_occurrence`,
 * `fire_series`) implements the same functions in Python; both are tested against recurrence.vectors.json, so the
 * two cannot drift.
 *
 * A rule (`repeat` of a record in state/scheduled/):
 *   { freq: 'daily' | 'weekly' | 'monthly' | 'yearly', interval: N >= 1, time: 'HH:MM', start: 'YYYY-MM-DD',
 *     byWeekday?: ['MO', …] (weekly), byMonthDay?: 1…31 | -1 (monthly; -1 = the last day), until?: 'YYYY-MM-DD',
 *     count?: N }
 * Dates and the time are the owner's wall clock in the owner's current working zone (no zone of its own: 09:00 is
 * 09:00 wherever the owner is). Daily at most often. A day 29-31 in a shorter month (and Feb 29 of a yearly rule)
 * falls on the month's last day. A wall-clock time that does not exist or exists twice (DST) maps with the UTC offset
 * in force before the switch (Python's fold=0): 02:30 on a spring-forward day is 03:30, the first of two 02:30s wins.
 * `count` is the number of runs sent (occurrences missed during an outage do not count).
 */

export const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
export const FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];
/** Most occurrences looked at for one answer: a daily rule over 50 years. */
const MAX_STEPS = 20000;
const DAY_MS = 86400000;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 'YYYY-MM-DD' -> days since 1970-01-01, or null. */
export function dayNumber(date) {
  const match = DATE_RE.exec(String(date ?? ''));
  if (!match) return null;
  const [, y, m, d] = match.map(Number);
  const ms = Date.UTC(y, m - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d)
    return null;
  return ms / DAY_MS;
}

/** Days since 1970-01-01 -> 'YYYY-MM-DD'. */
export function dateOf(days) {
  return new Date(days * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Monday … 6 = Sunday. */
function weekdayIndex(days) {
  // 1970-01-01 was a Thursday
  return (((days + 3) % 7) + 7) % 7;
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Day `day` (1-31 or -1 = last) of month `m` (1-12) of year `y`, clamped to the month's last day. */
function monthDay(y, m, day) {
  const last = daysInMonth(y, m);
  const d = day === -1 ? last : Math.min(day, last);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

/** Offset of `zone` from UTC (minutes, east positive) at the instant `ms`. */
function zoneOffset(zone, ms) {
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
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

/**
 * The UTC instant (ms) of wall-clock `time` on local `date` in `zone`, with Python's fold=0: a time in a DST gap or
 * overlap uses the offset in force before the switch.
 */
export function wallToUtc(date, time, zone) {
  const days = dayNumber(date);
  const match = TIME_RE.exec(String(time ?? ''));
  if (days === null || !match) return null;
  const naive = days * DAY_MS + (Number(match[1]) * 60 + Number(match[2])) * 60000;
  // The offset before any switch near this time (zones switch at most once in a day)
  const before = zoneOffset(zone, naive - DAY_MS);
  const after = zoneOffset(zone, naive + DAY_MS);
  const valid = [before, after]
    .map((offset) => naive - offset * 60000)
    .filter((utc) => zoneOffset(zone, utc) * 60000 === naive - utc);
  if (valid.length > 0) return Math.min(...valid);
  // In a gap: the offset before the switch
  return naive - before * 60000;
}

/** Whether `zone` is a time zone Intl knows. */
export function isZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(zone) });
    return Boolean(zone);
  } catch {
    return false;
  }
}

/**
 * A rule checked and filled in (`start` given; byWeekday defaults to the start's weekday, byMonthDay to its day), or
 * { error }.
 */
export function normalizeRule(input) {
  const rule = input && typeof input === 'object' ? input : {};
  const freq = String(rule.freq ?? '').toLowerCase();
  if (!FREQUENCIES.includes(freq))
    return { error: `freq must be one of ${FREQUENCIES.join(', ')} (daily at most often)` };
  const interval =
    rule.interval === undefined || rule.interval === null ? 1 : Number(rule.interval);
  if (!Number.isInteger(interval) || interval < 1 || interval > 366)
    return { error: 'interval must be a whole number from 1 to 366' };
  const time = String(rule.time ?? '');
  if (!TIME_RE.test(time)) return { error: 'time must be HH:MM (24 h)' };
  const start = String(rule.start ?? '');
  const startDay = dayNumber(start);
  if (startDay === null) return { error: 'start must be a date YYYY-MM-DD' };
  const out = { freq, interval, time, start };
  if (freq === 'weekly') {
    const days = rule.byWeekday === undefined || rule.byWeekday === null ? [] : rule.byWeekday;
    if (!Array.isArray(days)) return { error: 'byWeekday must be a list like ["MO", "TH"]' };
    const upper = days.map((d) => String(d).toUpperCase());
    if (upper.some((d) => !WEEKDAYS.includes(d)))
      return { error: `byWeekday takes ${WEEKDAYS.join(', ')}` };
    const set = upper.length ? upper : [WEEKDAYS[weekdayIndex(startDay)]];
    out.byWeekday = WEEKDAYS.filter((d) => set.includes(d));
  } else if (rule.byWeekday !== undefined && rule.byWeekday !== null) {
    return { error: 'byWeekday is only for weekly rules' };
  }
  if (freq === 'monthly') {
    const day =
      rule.byMonthDay === undefined || rule.byMonthDay === null
        ? Number(start.slice(8, 10))
        : Number(rule.byMonthDay);
    if (!Number.isInteger(day) || !(day === -1 || (day >= 1 && day <= 31)))
      return { error: 'byMonthDay must be 1-31 or -1 (the last day)' };
    out.byMonthDay = day;
  } else if (rule.byMonthDay !== undefined && rule.byMonthDay !== null) {
    return { error: 'byMonthDay is only for monthly rules' };
  }
  if (rule.until !== undefined && rule.until !== null && rule.until !== '') {
    const until = dayNumber(rule.until);
    if (until === null) return { error: 'until must be a date YYYY-MM-DD' };
    if (until < startDay) return { error: 'until is before start' };
    out.until = String(rule.until);
  }
  if (rule.count !== undefined && rule.count !== null && rule.count !== '') {
    const count = Number(rule.count);
    if (!Number.isInteger(count) || count < 1 || count > 10000)
      return { error: 'count must be a whole number from 1 to 10000' };
    out.count = count;
  }
  return { rule: out };
}

/** Occurrence dates (days since epoch) of a normalized rule, ascending, from its start up to `until`. */
function* occurrenceDays(rule) {
  const start = dayNumber(rule.start);
  const until = rule.until ? dayNumber(rule.until) : Infinity;
  const [sy, sm] = [Number(rule.start.slice(0, 4)), Number(rule.start.slice(5, 7))];
  for (let k = 0; k < MAX_STEPS; k++) {
    let days = [];
    if (rule.freq === 'daily') {
      days = [start + k * rule.interval];
    } else if (rule.freq === 'weekly') {
      const monday = start - weekdayIndex(start) + 7 * k * rule.interval;
      days = rule.byWeekday.map((d) => monday + WEEKDAYS.indexOf(d));
    } else if (rule.freq === 'monthly') {
      const index = sm - 1 + k * rule.interval;
      days = [monthDay(sy + Math.floor(index / 12), (index % 12) + 1, rule.byMonthDay)];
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

/**
 * The first occurrence after local date `afterDate` (exclusive; null = from the start) and after the instant
 * `notBefore` (ms, exclusive; null = no bound), skipping `exceptions`, in `zone`: { date, at (UTC ISO) } or null when
 * the series has no more.
 */
export function nextOccurrence(
  rule,
  { afterDate = null, notBefore = null, zone, exceptions = [] }
) {
  const after = afterDate ? dayNumber(afterDate) : -Infinity;
  const skip = new Set(exceptions);
  for (const day of occurrenceDays(rule)) {
    if (day <= after) continue;
    const date = dateOf(day);
    if (skip.has(date)) continue;
    const at = wallToUtc(date, rule.time, zone);
    if (notBefore !== null && at <= notBefore) continue;
    return { date, at: isoSeconds(at) };
  }
  return null;
}

/** ISO time without milliseconds ("2026-12-08T08:00:00Z"). */
export function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
}

/**
 * dev-bot's minute tick for one series record, at `now` (ms) in the owner's current `zone`. Returns
 *   { fire: false, record }                      nothing due (record possibly re-timed for a changed zone: `changed`)
 *   { fire: true, missed, record, finished }     send it now; `record` is the series after this run (write it before
 *                                                sending), `finished` = delete it instead (no more occurrences)
 * Drafts and paused series never fire. A zone different from the one `dueAt` was computed in re-times the next
 * occurrence first: after the last run's date and after `anchorAt` (when the series was activated, resumed or
 * changed), so a date already run is not run again and an occurrence that became due in the new zone runs once.
 */
export function fireSeries(input, now, zone) {
  let record = { ...input };
  let changed = false;
  if (record.state !== 'active') return { fire: false, changed: false, record };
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
  if (Date.parse(record.dueAt) > now) return { fire: false, changed, record };
  // Occurrences that came due after this one and are past too: one catch-up run
  let missed = 0;
  let lastFiredDate = record.dueDate;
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
  const after = {
    ...record,
    fired,
    lastFiredDate,
    lastFiredAt: isoSeconds(now),
    ...(next ? { dueAt: next.at, dueDate: next.date, dueZone: zone } : {}),
  };
  return { fire: true, missed, finished, changed: true, record: after };
}

const WEEKDAY_SHORT = { MO: 'пн', TU: 'вт', WE: 'ср', TH: 'чт', FR: 'пт', SA: 'сб', SU: 'нд' };
const EVERY_WEEKDAY = {
  MO: 'щопонеділка',
  TU: 'щовівторка',
  WE: 'щосереди',
  TH: 'щочетверга',
  FR: "щоп'ятниці",
  SA: 'щосуботи',
  SU: 'щонеділі',
};

/** Ukrainian plural: plural(2, ['день', 'дні', 'днів']) -> 'дні'. */
export function plural(n, [one, few, many]) {
  const tens = n % 100;
  const units = n % 10;
  if (tens >= 11 && tens <= 14) return many;
  if (units === 1) return one;
  if (units >= 2 && units <= 4) return few;
  return many;
}

/** 'YYYY-MM-DD' -> 'DD.MM.YYYY'. */
function dotted(date) {
  return `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}`;
}

/**
 * A normalized rule in the owner's words: "щопонеділка о 09:00", "кожні 3 дні о 08:30", "щомісяця в останній день
 * о 20:00, до 31.12.2027", "щобудня о 08:00, 10 разів".
 */
export function describeRule(rule) {
  const n = rule.interval;
  const at = `о ${rule.time}`;
  let head;
  if (rule.freq === 'daily') {
    head = n === 1 ? 'щодня' : `кожні ${n} ${plural(n, ['день', 'дні', 'днів'])}`;
  } else if (rule.freq === 'weekly') {
    const days = rule.byWeekday;
    const weekdays = days.length === 5 && WEEKDAYS.slice(0, 5).every((d) => days.includes(d));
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
    const day = rule.byMonthDay === -1 ? 'в останній день' : `${rule.byMonthDay}-го числа`;
    head =
      n === 1
        ? `щомісяця ${day}`
        : `кожні ${n} ${plural(n, ['місяць', 'місяці', 'місяців'])} ${day}`;
  } else {
    const day = `${rule.start.slice(8, 10)}.${rule.start.slice(5, 7)}`;
    head = n === 1 ? `щороку ${day}` : `кожні ${n} ${plural(n, ['рік', 'роки', 'років'])} ${day}`;
  }
  const tail = [];
  if (rule.until) tail.push(`до ${dotted(rule.until)}`);
  if (rule.count) tail.push(`${rule.count} ${plural(rule.count, ['раз', 'рази', 'разів'])}`);
  return [`${head} ${at}`, ...tail].join(', ');
}

/** The next `n` occurrences after the instant `notBefore` (ms) in `zone`, for the confirmation. */
export function upcoming(rule, { zone, notBefore, exceptions = [], n = 3 }) {
  const out = [];
  let afterDate = null;
  for (let i = 0; i < n; i++) {
    const next = nextOccurrence(rule, { afterDate, notBefore, zone, exceptions });
    if (!next) break;
    out.push(next);
    afterDate = next.date;
  }
  return out;
}
