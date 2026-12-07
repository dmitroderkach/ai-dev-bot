/**
 * Background tasks in the chat, without side effects: the fast lane's stop buttons (/background) and the offer to
 * restore the previous run's tasks, in the chat language.
 */
import type { PlainTextKey } from '../../i18n/catalogues';
import type { Translator } from '../../i18n/Translator';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
import type { BackgroundRecord } from './BackgroundRecords';
import { CALLBACK_DATA_MAX, callbackData, escapeHtml } from '../telegram/TelegramFormat';
import { clipText } from '../telegram/TextClip';

/** A background task of the worker as its progress record lists it. */
export interface BackgroundTaskView {
  id?: string;
  type?: string;
  description?: string;
  since?: string;
}

/**
 * `/background` in the fast lane while the worker runs: a stop button per task (its SDK task id; the fast lane's `f|`
 * prefix leaves 62 bytes). A task whose id would not fit gets no button.
 */
export function backgroundStopKeyboard(
  i18n: Translator,
  tasks: BackgroundTaskView[] | null | undefined
): InlineKeyboard | undefined {
  const rows: InlineButton[][] = [];
  (tasks ?? []).forEach((task, i) => {
    if (!task?.id || Buffer.byteLength(`f|bgs:${task.id}`) > CALLBACK_DATA_MAX) return;
    rows.push([
      {
        text: i18n.t('keyboards.backgroundStop', { n: i + 1 }),
        callback_data: callbackData('bgs', task.id),
      },
    ]);
  });
  return rows.length ? { inline_keyboard: rows } : undefined;
}

/** Background tasks of the previous run offered for restoring: what each was, why and when it started. */
export function backgroundRestoreHtml(
  i18n: Translator,
  records: BackgroundRecord[],
  {
    picked = new Set<number>(),
    decision = null,
    timeZone,
  }: { picked?: Set<number>; decision?: 'restore' | 'none' | null; timeZone?: string } = {}
): string {
  const heads: Record<string, PlainTextKey> = {
    null: 'keyboards.restoreHeadOffer',
    restore: 'keyboards.restoreHeadRestore',
    none: 'keyboards.restoreHeadNone',
  };
  const head = i18n.t(heads[decision ?? 'null']);
  const items = records.map((record, i) => {
    const agent = record.taskType === 'local_agent' || Boolean(record.prompt && !record.command);
    const mark = decision === 'restore' ? (picked.has(i) ? '✓ ' : '✗ ') : '';
    const kind = agent
      ? `${i18n.t('keyboards.restoreSubagent')}${record.subagentType ? ` ${escapeHtml(record.subagentType)}` : ''}`
      : `💻 ${escapeHtml(record.tool ?? i18n.t('keyboards.restoreCommand'))}`;
    const lines = [
      `${mark}<b>${i + 1}.</b> ${kind} · ${escapeHtml(clipText(record.description, 120))}`,
    ];
    if (record.command) lines.push(`<pre>${escapeHtml(clipText(record.command, 400))}</pre>`);
    else if (record.prompt)
      lines.push(
        i18n.t('keyboards.restoreTask', { prompt: escapeHtml(clipText(record.prompt, 300)) })
      );
    if (record.purpose)
      lines.push(
        i18n.t('keyboards.restorePurpose', { purpose: escapeHtml(clipText(record.purpose, 300)) })
      );
    if (record.startedAt) {
      const started = new Date(record.startedAt).toLocaleString(i18n.locale, {
        ...(timeZone ? { timeZone } : {}),
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      lines.push(i18n.t('keyboards.restoreStarted', { when: started }));
    }
    return lines.join('\n');
  });
  const tail = decision ? '' : `\n\n${i18n.t('keyboards.restoreQuestion')}`;
  return `${head}\n\n${items.join('\n\n')}${tail}`;
}

/** Buttons of the restore offer: one toggle per task, then restore the picked ones, all, or none. */
export function backgroundRestoreKeyboard(
  i18n: Translator,
  id: string,
  records: BackgroundRecord[],
  picked: Set<number> = new Set()
): InlineKeyboard {
  const labelMax = 40;
  const rows: InlineButton[][] = records.map((record, i) => [
    {
      text: `${picked.has(i) ? '☑️' : '⬜'} ${i + 1}. ${String(record.description || record.command || i18n.t('keyboards.restoreTaskLabel')).slice(0, labelMax)}`,
      callback_data: callbackData('bg', id, String(i)),
    },
  ]);
  if (picked.size)
    rows.push([
      {
        text: i18n.t('keyboards.restorePicked', { count: picked.size }),
        callback_data: callbackData('bg', id, 'picked'),
      },
    ]);
  rows.push([
    { text: i18n.t('keyboards.restoreAll'), callback_data: callbackData('bg', id, 'all') },
    { text: i18n.t('keyboards.restoreNone'), callback_data: callbackData('bg', id, 'none') },
  ]);
  return { inline_keyboard: rows };
}
