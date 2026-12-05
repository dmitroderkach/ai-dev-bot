/**
 * Scheduled tasks of the owner (docs/DEV_WORKER.md, "Scheduled tasks"), shared by the worker's `schedule` command
 * (schedule.sh, schedule-cli.mjs) and the fast lane's tools: one record per task in the state bucket,
 * `state/scheduled/<id>.json`. A one-off task = { id, dueAt (UTC ISO), timeZone, text, createdAt }; a recurring series
 * (plan "Recurring scheduled tasks") = { id, text, createdAt, state: draft | active | paused, repeat (recurrence.mjs
 * rule), exceptions, fired, dueAt / dueDate / dueZone (the next occurrence, in the owner's current zone), anchorAt,
 * lastFiredDate, pending (a change waiting for the owner's button), announcedAt }. The dev-bot Lambda checks them
 * every minute and sends a due task as the owner's message; a series is rewritten with its next occurrence.
 *
 * A series is created as a draft and runs only after the owner's ✅ button (src/commands/FastLaneCommands.ts); a change of its
 * text or rule waits for the same button as `pending`. Pausing, resuming, skipping one occurrence and cancelling only
 * reduce what runs.
 */

import { createHash } from 'node:crypto';

import {
  describeRule,
  isoSeconds,
  nextOccurrence,
  normalizeRule,
  upcoming,
  wallToUtc,
} from './recurrence.mjs';

export const SCHEDULED_PREFIX = 'state/scheduled/';
export const DEFAULT_TIME_ZONE = 'Europe/Warsaw';

/** Offset of `zone` from UTC (minutes, east positive) at the instant `date`. */
function zoneOffsetMinutes(zone, date) {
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
  return Math.round((asUtc - date.getTime()) / 60000);
}

/**
 * The UTC instant of a local wall-clock time "YYYY-MM-DD HH:MM" in `zone` (daylight saving time included), or null
 * for a malformed time or zone.
 */
export function localToUtc(when, zone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(String(when ?? '').trim());
  if (!match) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    return null;
  }
  const [, y, mo, d, h, mi] = match.map(Number);
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  // Two passes: the offset at the guessed instant can differ around a DST switch
  let utc = naive - zoneOffsetMinutes(zone, new Date(naive)) * 60000;
  utc = naive - zoneOffsetMinutes(zone, new Date(utc)) * 60000;
  return new Date(utc);
}

/**
 * A new task record, or { error } (malformed time / zone, not in the future, empty text). `random` and `now` are
 * injectable for tests.
 */
export function newScheduledTask(
  { when, text, zone },
  { now = new Date(), random = Math.random } = {}
) {
  const timeZone = zone || DEFAULT_TIME_ZONE;
  const body = String(text ?? '').trim();
  if (!body) return { error: 'empty task text' };
  const due = localToUtc(when, timeZone);
  if (!due)
    return {
      error: `invalid time "${when}" or time zone "${timeZone}" (expected YYYY-MM-DD HH:MM)`,
    };
  if (due.getTime() <= now.getTime())
    return { error: `${when} (${timeZone}) is not in the future` };
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, '');
  const id = `${stamp}-${Math.floor(random() * 32768)}`;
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
export function validTaskId(id) {
  return /^\d{8}T\d{6}-\d{1,5}$/.test(String(id ?? '')) ? String(id) : null;
}

/** One line per task for the chat / the CLI: id, due time in UTC and local, text. */
export function describeTask(task) {
  const local = new Date(task.dueAt).toLocaleString('uk-UA', { timeZone: task.timeZone });
  return `${task.id}\t${task.dueAt}\t${local} ${task.timeZone}\t${String(task.text).replace(/\n/g, ' ').slice(0, 200)}`;
}

// ---------------------------------------------------------------------------------------------- recurring series

/** At most this many series (drafts, active and paused) at once: a guard against runaway cost. */
export const MAX_SERIES = 20;
/** A draft the owner did not confirm is dropped after a day (dev-bot's tick; the lists skip it). */
export const DRAFT_TTL_MS = 24 * 3600 * 1000;

export const isSeries = (record) => Boolean(record && typeof record === 'object' && record.repeat);

/** The key of a task / series record. */
export const scheduledKey = (id) => `${SCHEDULED_PREFIX}${id}.json`;

/** 'YYYY-MM-DD' of the instant `ms` in `zone`. */
export function localDate(ms, zone) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: zone });
}

/** A draft older than DRAFT_TTL_MS (dropped by dev-bot; never shown or confirmed). */
export function draftExpired(record, now) {
  return record?.state === 'draft' && now - Date.parse(record.createdAt) > DRAFT_TTL_MS;
}

/**
 * What a confirmation asks the owner to approve (a pending change's text and rule, else the draft's), as a short hash.
 * The confirmation's ✅ / ✖️ carry it, and a press applies only when the record still hashes the same: a draft or a
 * change rewritten after it was shown (say, by a later turn that read web or log text) is shown again instead.
 */
export function seriesVersion(record) {
  const shown = record?.pending ?? record ?? {};
  return createHash('sha256')
    .update(JSON.stringify({ text: shown.text ?? null, repeat: shown.repeat ?? null }))
    .digest('hex')
    .slice(0, 10);
}

/** The record says the turn that wrote its draft or its pending change read web or log text. */
export function seriesUntrusted(record) {
  return Boolean(record?.pending ? record.pending.untrusted : record?.untrusted);
}

function newId(now, random) {
  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, '');
  return `${stamp}-${Math.floor(random() * 32768)}`;
}

/**
 * A rule from the model's or the CLI's input: `start` defaults to today in `zone`; the normalization dev-bot expects
 * (recurrence.mjs normalizeRule). { rule } or { error }.
 */
export function seriesRule(input, now, zone) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { error: 'repeat must be an object' };
  const clean = Object.fromEntries(
    Object.entries(input).filter(
      ([, value]) => value !== undefined && value !== null && value !== ''
    )
  );
  return normalizeRule({ ...clean, start: clean.start || localDate(now, zone) });
}

/**
 * A new series as a draft (it runs only after the owner's ✅): { record } or { error } (bad rule, empty text, no
 * occurrence after now). `now` (ms) and `random` are injectable for tests.
 */
export function newSeriesDraft(
  { repeat, text },
  { now = Date.now(), zone = DEFAULT_TIME_ZONE, random = Math.random } = {}
) {
  const body = String(text ?? '').trim();
  if (!body) return { error: 'empty task text' };
  const { rule, error } = seriesRule(repeat, now, zone);
  if (error) return { error };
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
function retimed(record, now, zone, extra = {}) {
  const next = nextOccurrence(record.repeat, {
    afterDate: record.lastFiredDate ?? null,
    notBefore: now,
    zone,
    exceptions: record.exceptions ?? [],
  });
  if (!next) return { error: 'the series has no more occurrences' };
  return { record: { ...record, ...extra, dueAt: next.at, dueDate: next.date, dueZone: zone } };
}

/** The owner's ✅ on a draft: active from now on (the first occurrence after now). */
export function activateSeries(record, now, zone) {
  if (!isSeries(record)) return { error: 'not a series' };
  if (record.state !== 'draft') return { error: 'the series is no longer a draft' };
  return retimed(record, now, zone, { state: 'active', anchorAt: isoSeconds(now) });
}

export function pauseSeries(record) {
  if (record?.state !== 'active') return { error: 'only an active series can be paused' };
  return { record: { ...record, state: 'paused' } };
}

/** A paused series runs again: the next occurrence after now (the ones during the pause are not caught up). */
export function resumeSeries(record, now, zone) {
  if (record?.state !== 'paused') return { error: 'only a paused series can be resumed' };
  return retimed(record, now, zone, { state: 'active', anchorAt: isoSeconds(now) });
}

/**
 * Skip the next occurrence only (an exception for its date): { record, skipped }, or { finished: true, record } when
 * no occurrence is left after it (the caller removes the series).
 */
export function skipNext(record, now, zone) {
  if (record?.state !== 'active' || !record.dueDate)
    return { error: 'only an active series has a next occurrence to skip' };
  const skipped = {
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
export function skippedAhead(record, now, zone) {
  if (!isSeries(record)) return [];
  return [...new Set(record.exceptions ?? [])]
    .filter((date) => {
      const at = wallToUtc(date, record.repeat.time, zone);
      return at !== null && at > now;
    })
    .sort();
}

/**
 * Bring back a skipped occurrence (owner, 2026-12-02: a skip could not be undone): `date` ('YYYY-MM-DD') or, without
 * it, the nearest skipped one still ahead. Its date leaves `exceptions`; an active series is re-timed from now, so a
 * brought-back occurrence that is the nearest becomes the next run. A skipped date already past is not run late (as
 * missed runs are not). { record, restored } or { error }. A series whose last occurrence was skipped was removed
 * then: nothing to bring back.
 */
export function unskipSeries(record, { date } = {}, now, zone) {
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
  const back = { ...record, exceptions: exceptions.filter((d) => d !== target) };
  if (record.state !== 'active') return { record: back, restored: target };
  const out = retimed(back, now, zone);
  return out.error ? out : { ...out, restored: target };
}

/**
 * A change of the text and / or the rule, kept as `pending` until the owner's button (the series runs as before
 * meanwhile). `repeat` may be partial: its fields replace the current rule's (a new freq drops the old weekdays and
 * day of month). { record } or { error }.
 */
export function updateSeries(record, { text, repeat } = {}, now, zone) {
  if (!isSeries(record)) return { error: 'not a series' };
  const pending = {};
  if (text !== undefined && text !== null && text !== '') {
    const body = String(text).trim();
    if (!body) return { error: 'empty task text' };
    pending.text = body;
  }
  if (repeat && typeof repeat === 'object' && Object.keys(repeat).length) {
    const base = { ...record.repeat };
    if (repeat.freq && repeat.freq !== base.freq) {
      delete base.byWeekday;
      delete base.byMonthDay;
    }
    const { rule, error } = seriesRule({ ...base, ...repeat }, now, zone);
    if (error) return { error };
    if (!nextOccurrence(rule, { notBefore: now, zone, exceptions: record.exceptions ?? [] }))
      return { error: 'the new rule has no occurrence after now' };
    pending.repeat = rule;
  }
  if (!Object.keys(pending).length) return { error: 'nothing to change (text or repeat)' };
  if (record.state === 'draft') {
    // A draft is not running yet: changed in place and confirmed anew (its ✅ carries the version shown, so a press on
    // the old confirmation applies nothing)
    const changed = { ...record, ...pending };
    for (const field of ['announcedAt', 'untrusted', 'pending']) delete changed[field];
    return { record: changed };
  }
  return { record: { ...record, pending: { ...pending, at: isoSeconds(now) } } };
}

/** The owner's ✅ on a pending change: applied; an active series is re-timed from now. */
export function confirmUpdate(record, now, zone) {
  if (!record?.pending) return { error: 'no change waits for confirmation' };
  const { pending, ...rest } = record;
  const applied = {
    ...rest,
    ...(pending.text ? { text: pending.text } : {}),
    ...(pending.repeat ? { repeat: pending.repeat } : {}),
  };
  if (applied.state !== 'active') return { record: applied };
  return retimed(applied, now, zone, { anchorAt: isoSeconds(now) });
}

/** The owner's ✖️ on a pending change: the series stays as it was. */
export function dropUpdate(record) {
  if (!record?.pending) return { error: 'no change waits for confirmation' };
  const rest = { ...record };
  delete rest.pending;
  return { record: rest };
}

/**
 * The owner changed the working time zone: an active series' next occurrence in the new zone, after its last run's
 * date and its anchor, as dev-bot's fireSeries re-times it. null when there is nothing to do.
 */
export function retimeForZone(record, zone) {
  if (record?.state !== 'active' || record.dueZone === zone) return null;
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
export function localWhen(iso, zone) {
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
function shortDate(date) {
  return `${date.slice(8, 10)}.${date.slice(5, 7)}`;
}

const STATE_WORDS = { draft: 'чернетка, чекає ✅', paused: 'на паузі', active: null };

/** One line of a series for the owner (/scheduled): "🔁 щопонеділка о 09:00 — text, наступний пн, 08.12, 09:00". */
export function seriesLine(record, zone, now = Date.now()) {
  const text = String(record.text).replace(/\n/g, ' ').slice(0, 300);
  const state = STATE_WORDS[record.state];
  const next =
    record.state === 'active' && record.dueAt ? `, наступний ${localWhen(record.dueAt, zone)}` : '';
  const change = record.pending ? ' (зміна чекає ✅)' : '';
  const ahead = skippedAhead(record, now, zone);
  const skipped = ahead.length ? `, пропущено: ${ahead.map(shortDate).join(', ')}` : '';
  return `🔁 ${describeRule(record.repeat)} — ${text}${next}${skipped}${state ? ` (${state})` : ''}${change}`;
}

/** One line of a series for the model / the CLI. */
export function describeSeries(record, zone, now = Date.now()) {
  const next =
    record.dueAt && record.state === 'active'
      ? `next ${record.dueAt} (${localWhen(record.dueAt, zone)} ${zone})`
      : 'no next run';
  const pending = record.pending ? `\tpending change: ${JSON.stringify(record.pending)}` : '';
  const ahead = skippedAhead(record, now, zone);
  const skipped = ahead.length ? `\tskipped ahead (can be brought back): ${ahead.join(', ')}` : '';
  const text = String(record.text).replace(/\n/g, ' ').slice(0, 200);
  return `${record.id}\tseries\t${record.state}\t${describeRule(record.repeat)}\t${next}\truns ${record.fired ?? 0}\t${text}${skipped}${pending}`;
}

/**
 * The confirmation the owner gets for a draft or a pending change (plain text): the rule in words, the next 3 dates,
 * the task, what each occurrence does, and a warning when the turn that wrote it read web or log text.
 */
export function confirmationText(record, { zone, now = Date.now(), tainted = false } = {}) {
  const update = Boolean(record.pending);
  const rule = update && record.pending.repeat ? record.pending.repeat : record.repeat;
  const text = update && record.pending.text ? record.pending.text : record.text;
  const dates = upcoming(rule, { zone, notBefore: now, exceptions: record.exceptions ?? [] }).map(
    (o) => localWhen(o.at, zone)
  );
  return [
    update ? '🔁 Змінити регулярну задачу?' : '🔁 Нова регулярна задача (чернетка)',
    `Правило: ${describeRule(rule)} (${zone})`,
    `Найближчі: ${dates.join('; ') || 'немає'}`,
    `Задача: ${String(text).slice(0, 1500)}`,
    ...(update
      ? [`Було: ${describeRule(record.repeat)} — ${String(record.text).slice(0, 300)}`]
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
export function countScheduled(records) {
  let oneOff = 0;
  let series = 0;
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (isSeries(record)) {
      if (record.state !== 'draft') series += 1;
    } else if (record.dueAt) oneOff += 1;
  }
  return { oneOff, series };
}

const isConflict = (error) => [409, 412].includes(error?.$metadata?.httpStatusCode);

/**
 * Read-modify-write of one series with a conditional write (s3-objects.mjs getObject / putObject / delete):
 * `change(record)` returns { record } (written), { delete: true }, or { error }. A record changed meanwhile (dev-bot
 * ran it, the other lane changed it) gives { conflict: true, error }: nothing is written. The result also carries
 * `before` (the record read).
 */
export async function changeSeries(store, id, change) {
  const key = scheduledKey(id);
  const current = await store.getObject(key);
  if (!current) return { error: `no scheduled task ${id}` };
  let record;
  try {
    record = JSON.parse(current.text);
  } catch {
    return { error: `scheduled task ${id} is unreadable` };
  }
  if (!isSeries(record)) return { error: `${id} is a one-off task, not a series` };
  const out = change(record);
  if (!out || out.error) return { ...out, error: out?.error ?? 'nothing changed', before: record };
  if (out.delete) {
    await store.delete(key);
    return { ...out, deleted: true, before: record };
  }
  try {
    await store.putObject(key, JSON.stringify(out.record), { ifMatch: current.etag });
  } catch (error) {
    if (isConflict(error))
      return { conflict: true, error: 'the series changed meanwhile, try again', before: record };
    throw error;
  }
  return { ...out, before: record };
}

/** All records of state/scheduled/ (unreadable ones skipped), one-off and series. */
export async function readScheduled(store, log = () => {}) {
  const records = [];
  for (const key of (await store.list(SCHEDULED_PREFIX)).filter((k) => k.endsWith('.json'))) {
    try {
      const record = JSON.parse((await store.get(key)) ?? 'null');
      if (record && typeof record === 'object') records.push(record);
    } catch (error) {
      log(`scheduled task ${key} unreadable`, error);
    }
  }
  return records;
}

/**
 * The owner changed the working time zone (/timezone in either lane): every active series' next run moves to the new
 * zone at once (conditional writes; dev-bot also re-times a series whose zone differs, should a write here fail).
 * Returns how many moved.
 */
export async function retimeAllSeries(store, zone, log = () => {}) {
  let moved = 0;
  const records = await readScheduled(store, log).catch((error) => {
    log('scheduled tasks unreadable', error);
    return [];
  });
  for (const record of records.filter((item) => isSeries(item) && item.state === 'active')) {
    const result = await changeSeries(store, record.id, (current) => {
      const next = retimeForZone(current, zone);
      return next ? { record: next } : { error: 'unchanged' };
    }).catch((error) => ({ error: String(error?.message ?? error) }));
    if (result.record) moved += 1;
    else if (result.error !== 'unchanged') log(`series ${record.id} not re-timed: ${result.error}`);
  }
  return moved;
}

/** Series counted against MAX_SERIES (drafts not yet expired, active, paused). */
export function seriesInUse(records, now) {
  return records.filter((record) => isSeries(record) && !draftExpired(record, now)).length;
}
