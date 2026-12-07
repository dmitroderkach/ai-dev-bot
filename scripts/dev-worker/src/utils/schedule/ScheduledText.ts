/**
 * Scheduled tasks in words, in the chat language: a series' line for the owner (/scheduled) and for the model / the
 * CLI, and the confirmation of a draft or a pending change.
 */
import type { Translator } from '../../i18n/Translator';
import type { RepeatRule, ScheduledRecord } from '../../types/scheduled';
import { describeRule, upcoming } from '../Recurrence';
import { seriesUntrusted, skippedAhead } from './SeriesLifecycle';

const TEXT_LINE_MAX = 300;
const TEXT_MODEL_MAX = 200;
const TEXT_CONFIRM_MAX = 1500;

/** A local date and time for the owner in the chat language: "Mon 08/12, 09:00" in English. */
export function localWhen(i18n: Translator, iso: string, zone: string): string {
  return new Date(iso).toLocaleString(i18n.locale, {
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

const STATE_WORDS = {
  draft: 'scheduled.stateDraft',
  paused: 'scheduled.statePaused',
} as const;

/** One line of a series for the owner (/scheduled): "🔁 every Monday at 09:00 — text, next Mon 08/12, 09:00". */
export function seriesLine(
  i18n: Translator,
  record: ScheduledRecord,
  zone: string,
  now: number = Date.now()
): string {
  const text = String(record.text).replace(/\n/g, ' ').slice(0, TEXT_LINE_MAX);
  const stateKey = STATE_WORDS[String(record.state) as keyof typeof STATE_WORDS];
  const state = stateKey ? ` (${i18n.t(stateKey)})` : '';
  const next =
    record.state === 'active' && record.dueAt
      ? i18n.t('scheduled.lineNext', { when: localWhen(i18n, record.dueAt, zone) })
      : '';
  const change = record.pending ? i18n.t('scheduled.lineChange') : '';
  const ahead = skippedAhead(record, now, zone);
  const skipped = ahead.length
    ? i18n.t('scheduled.lineSkipped', { dates: ahead.map(shortDate).join(', ') })
    : '';
  return `🔁 ${describeRule(i18n, record.repeat as RepeatRule)} — ${text}${next}${skipped}${state}${change}`;
}

/** One line of a series for the model / the CLI (the rule and the dates in the chat language). */
export function describeSeries(
  i18n: Translator,
  record: ScheduledRecord,
  zone: string,
  now: number = Date.now()
): string {
  const next =
    record.dueAt && record.state === 'active'
      ? `next ${record.dueAt} (${localWhen(i18n, record.dueAt, zone)} ${zone})`
      : 'no next run';
  const pending = record.pending ? `\tpending change: ${JSON.stringify(record.pending)}` : '';
  const ahead = skippedAhead(record, now, zone);
  const skipped = ahead.length ? `\tskipped ahead (can be brought back): ${ahead.join(', ')}` : '';
  const text = String(record.text).replace(/\n/g, ' ').slice(0, TEXT_MODEL_MAX);
  return `${record.id}\tseries\t${record.state}\t${describeRule(i18n, record.repeat as RepeatRule)}\t${next}\truns ${record.fired ?? 0}\t${text}${skipped}${pending}`;
}

/**
 * The confirmation the owner gets for a draft or a pending change (plain text): the rule in words, the next 3 dates,
 * the task, what each occurrence does, and a warning when the turn that wrote it read web or log text.
 */
export function confirmationText(
  i18n: Translator,
  record: ScheduledRecord,
  { zone, now = Date.now(), tainted = false }: { zone: string; now?: number; tainted?: boolean }
): string {
  const update = Boolean(record.pending);
  const rule = (
    update && record.pending?.repeat ? record.pending.repeat : record.repeat
  ) as RepeatRule;
  const text = update && record.pending?.text ? record.pending.text : record.text;
  const dates = upcoming(rule, { zone, notBefore: now, exceptions: record.exceptions ?? [] }).map(
    (o) => localWhen(i18n, o.at, zone)
  );
  return [
    i18n.t(update ? 'scheduled.confirmUpdateTitle' : 'scheduled.confirmNewTitle'),
    i18n.t('scheduled.confirmRule', { rule: describeRule(i18n, rule), zone }),
    i18n.t('scheduled.confirmNext', {
      dates: dates.join('; ') || i18n.t('scheduled.confirmNone'),
    }),
    i18n.t('scheduled.confirmTask', { text: String(text).slice(0, TEXT_CONFIRM_MAX) }),
    ...(update
      ? [
          i18n.t('scheduled.confirmBefore', {
            rule: describeRule(i18n, record.repeat as RepeatRule),
            text: String(record.text).slice(0, TEXT_LINE_MAX),
          }),
        ]
      : []),
    i18n.t('scheduled.confirmEach'),
    ...(tainted || seriesUntrusted(record) ? [i18n.t('scheduled.confirmTainted')] : []),
    i18n.t(update ? 'scheduled.confirmUpdateNote' : 'scheduled.confirmDraftNote'),
  ].join('\n');
}
