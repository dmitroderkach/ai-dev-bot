/**
 * `/scheduled` and the series buttons, without side effects: the list (series first, then one-off tasks), its order,
 * its buttons, a series confirmation's ✅ / ✖️ and the button that brings a skipped date back.
 */
import type { Translator } from '../../i18n/Translator';
import type { ScheduledRecord } from '../../types/scheduled';
import type { InlineKeyboard } from '../../types/telegram';
import { isSeries } from './ScheduledRecords';
import { seriesLine } from './ScheduledText';
import { skippedAhead } from './SeriesLifecycle';
import { callbackData, escapeHtml } from '../telegram/TelegramFormat';

const TASK_TEXT_MAX = 300;

/**
 * `/scheduled`: the recurring series first (seriesLine: the rule, the task, the next run or the state), then the
 * one-off tasks by time. `tasks` in the order the keyboard numbers them (scheduledOrder).
 */
export function scheduledHtml(
  i18n: Translator,
  tasks: ScheduledRecord[],
  timeZone: string
): string {
  if (!tasks.length) return i18n.t('keyboards.scheduledNone');
  return [
    i18n.t('keyboards.scheduledHeader', { zone: escapeHtml(timeZone) }),
    '',
    ...tasks.map((task, i) => {
      if (isSeries(task)) return `<b>${i + 1}.</b> ${escapeHtml(seriesLine(i18n, task, timeZone))}`;
      const when = new Date(String(task.dueAt)).toLocaleString(i18n.locale, {
        timeZone,
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      return `<b>${i + 1}.</b> ${escapeHtml(when)} — ${escapeHtml(String(task.text).slice(0, TASK_TEXT_MAX))}`;
    }),
  ].join('\n');
}

/** The order of /scheduled: series (by their next run, drafts and paused last), then one-off tasks by time. */
export function scheduledOrder(tasks: ScheduledRecord[]): ScheduledRecord[] {
  const rank: Record<string, number> = { active: 0, draft: 1, paused: 2 };
  const unranked = 3;
  const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const series = tasks
    .filter(isSeries)
    .sort(
      (a, b) =>
        (rank[String(a.state)] ?? unranked) - (rank[String(b.state)] ?? unranked) ||
        by(String(a.dueAt ?? a.createdAt ?? ''), String(b.dueAt ?? b.createdAt ?? ''))
    );
  const oneOff = tasks
    .filter((task) => !isSeries(task) && task.dueAt)
    .sort((a, b) => by(String(a.dueAt), String(b.dueAt)));
  return [...series, ...oneOff];
}

/**
 * The buttons of /scheduled: a cancel button per one-off task (`sch:<id>`); with `seriesButtons` (the fast lane, which
 * handles `series:` presses) rows per series: a draft ✅ / ✖️, a change waiting ✅ / ✖️, an active series "⏸ Pause" /
 * "⏭ Skip" and, on its own row, "🗑 Cancel series", a paused one "▶️ Resume" and the same cancel row. The
 * worker (no series buttons) offers the cancel button for a series too (`sch:` deletes the record).
 */
export function scheduledKeyboard(
  i18n: Translator,
  tasks: ScheduledRecord[],
  {
    seriesButtons = false,
    timeZone = 'Europe/Warsaw',
    now = Date.now(),
  }: { seriesButtons?: boolean; timeZone?: string; now?: number } = {}
): InlineKeyboard {
  return {
    inline_keyboard: tasks.flatMap((task, i) => {
      const n = i + 1;
      if (!isSeries(task) || !seriesButtons)
        return [
          [
            {
              text: i18n.t(isSeries(task) ? 'keyboards.cancelSeries' : 'keyboards.cancelTask', {
                n,
              }),
              callback_data: callbackData('sch', task.id),
            },
          ],
        ];
      const button = (text: string, action: string) => ({
        text,
        callback_data: callbackData('series', task.id, action),
      });
      // A draft or a change waiting: the confirm button sends the full confirmation (its own ✅ carries the version)
      if (task.state === 'draft')
        return [
          [
            button(i18n.t('keyboards.seriesCreate', { n }), 'show'),
            button(i18n.t('keyboards.seriesDrop', { n }), 'no'),
          ],
        ];
      if (task.pending)
        return [
          [
            button(i18n.t('keyboards.seriesChange', { n }), 'show'),
            button(i18n.t('keyboards.seriesKeep', { n }), 'upd-no'),
          ],
        ];
      const cancel = [button(i18n.t('keyboards.cancelSeries', { n }), 'del')];
      // A skipped occurrence still ahead can be brought back (the nearest one; the line lists them all)
      const unskip = skippedAhead(task, now, timeZone).length
        ? [[button(i18n.t('keyboards.seriesUnskip', { n }), 'unskip')]]
        : [];
      if (task.state === 'paused')
        return [[button(i18n.t('keyboards.seriesResume', { n }), 'resume')], ...unskip, cancel];
      return [
        [
          button(i18n.t('keyboards.seriesPause', { n }), 'pause'),
          button(i18n.t('keyboards.seriesSkip', { n }), 'skip'),
        ],
        ...unskip,
        cancel,
      ];
    }),
  };
}

/**
 * The buttons under a series confirmation (a draft, or a change waiting: `update`), with the version shown
 * (seriesVersion): ✅ applies only that version.
 */
export function seriesConfirmKeyboard(
  i18n: Translator,
  id: string,
  { update = false, version }: { update?: boolean; version?: string } = {}
): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        {
          text: i18n.t(update ? 'keyboards.confirmChange' : 'keyboards.confirmCreate'),
          callback_data: callbackData('series', id, update ? 'upd-ok' : 'ok', version),
        },
        {
          text: i18n.t('keyboards.confirmCancel'),
          callback_data: callbackData('series', id, update ? 'upd-no' : 'no', version),
        },
      ],
    ],
  };
}

/** The button under a skip message: brings that date back (`series:<id>:unskip:YYYYMMDD`). */
export function unskipKeyboard(i18n: Translator, id: string, date: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        {
          text: i18n.t('keyboards.unskip'),
          callback_data: callbackData('series', id, 'unskip', date.replace(/-/g, '')),
        },
      ],
    ],
  };
}
