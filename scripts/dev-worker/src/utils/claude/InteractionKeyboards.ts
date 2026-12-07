/**
 * Claude's interactions in the chat, without side effects: an AskUserQuestion question, the plan approval and a
 * permission prompt (their buttons and HTML texts, in the chat language).
 */
import type { Translator } from '../../i18n/Translator';
import type { AskQuestion } from '../../types/chat';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
import { buttonText } from '../telegram/Buttons';
import { callbackData, escapeHtml } from '../telegram/TelegramFormat';

const PREVIEW_MAX = 600;
const COMMAND_SHOWN_MAX = 1500;
const CONTENT_SHOWN_MAX = 1200;
const REASON_SHOWN_MAX = 300;

/**
 * Keyboard of one AskUserQuestion question: one option per row ("☑️" marks the picked ones of a multi-select), then
 * "Done" for a multi-select and "Own answer".
 */
export function questionKeyboard(
  i18n: Translator,
  id: string,
  index: number,
  question: AskQuestion,
  picked: Set<number> = new Set()
): InlineKeyboard {
  const rows: InlineButton[][] = question.options.map((option, i) => [
    {
      text: buttonText(
        `${question.multiSelect ? (picked.has(i) ? '☑️ ' : '⬜ ') : ''}${option.label}`
      ),
      callback_data: callbackData('q', id, `${index}.${i}`),
    },
  ]);
  if (question.multiSelect) {
    rows.push([
      { text: i18n.t('keyboards.done'), callback_data: callbackData('q', id, `${index}.done`) },
    ]);
  }
  // A buttons-only question (the fast lane's taint gate) has no "own answer": a text message stays a message
  if (!question.buttonsOnly)
    rows.push([
      { text: i18n.t('keyboards.ownAnswer'), callback_data: callbackData('q', id, `${index}.own`) },
    ]);
  return { inline_keyboard: rows };
}

/** The text of one AskUserQuestion question (HTML): header, question, options with their descriptions. */
export function questionHtml(
  i18n: Translator,
  question: AskQuestion,
  index: number,
  total: number
): string {
  const lines = [
    `❓ <b>${escapeHtml(question.header || i18n.t('keyboards.questionHeader'))}</b>${total > 1 ? ` (${index + 1}/${total})` : ''}`,
    escapeHtml(question.question),
    '',
  ];
  question.options.forEach((option, i) => {
    lines.push(`<b>${i + 1}. ${escapeHtml(option.label)}</b>`);
    if (option.description) lines.push(escapeHtml(option.description));
    if (option.preview)
      lines.push(`<pre>${escapeHtml(String(option.preview).slice(0, PREVIEW_MAX))}</pre>`);
  });
  lines.push(
    '',
    question.multiSelect
      ? i18n.t('keyboards.questionHintMulti')
      : i18n.t('keyboards.questionHintSingle')
  );
  return lines.join('\n');
}

export function planKeyboard(i18n: Translator, id: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: i18n.t('keyboards.planYesAuto'), callback_data: callbackData('p', id, 'auto') }],
      [{ text: i18n.t('keyboards.planYesBypass'), callback_data: callbackData('p', id, 'bypass') }],
      [{ text: i18n.t('keyboards.planYesManual'), callback_data: callbackData('p', id, 'manual') }],
      [{ text: i18n.t('keyboards.planRevise'), callback_data: callbackData('p', id, 'revise') }],
    ],
  };
}

export function permissionKeyboard(
  i18n: Translator,
  id: string,
  canAlwaysAllow: boolean
): InlineKeyboard {
  const row = [
    { text: i18n.t('keyboards.allow'), callback_data: callbackData('perm', id, 'allow') },
    { text: i18n.t('keyboards.deny'), callback_data: callbackData('perm', id, 'deny') },
  ];
  return {
    inline_keyboard: canAlwaysAllow
      ? [
          row,
          [
            {
              text: i18n.t('keyboards.allowAlways'),
              callback_data: callbackData('perm', id, 'always'),
            },
          ],
        ]
      : [row],
  };
}

/** The details a permission prompt shows. */
export interface PermissionDetails {
  title?: string;
  agentID?: string;
  description?: string;
  decisionReason?: string;
}

/** What a permission prompt asks for, in one HTML message: the action and its details (command, file, diff). */
export function permissionHtml(
  i18n: Translator,
  toolName: string,
  input: Record<string, unknown> = {},
  options: PermissionDetails = {}
): string {
  const title = options.title || i18n.t('keyboards.permissionTitle', { tool: toolName });
  const lines = [`🔐 <b>${escapeHtml(title)}</b>`];
  if (options.agentID)
    lines.push(i18n.t('keyboards.permissionSubagent', { agent: escapeHtml(options.agentID) }));
  if (options.description) lines.push(escapeHtml(options.description));
  if (typeof input.command === 'string') {
    lines.push(`<pre>${escapeHtml(input.command.slice(0, COMMAND_SHOWN_MAX))}</pre>`);
    if (input.description) lines.push(`<i>${escapeHtml(input.description)}</i>`);
  } else if (typeof input.file_path === 'string') {
    const file = input.file_path;
    // Shown once: Claude Code's title or description of the prompt often names the file already
    if (![options.title, options.description].some((text) => text?.includes(file)))
      lines.push(`<code>${escapeHtml(file)}</code>`);
    if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
      const diff = [
        ...input.old_string.split('\n').map((line) => `- ${line}`),
        ...input.new_string.split('\n').map((line) => `+ ${line}`),
      ].join('\n');
      lines.push(`<pre>${escapeHtml(diff.slice(0, COMMAND_SHOWN_MAX))}</pre>`);
    } else if (typeof input.content === 'string') {
      lines.push(`<pre>${escapeHtml(input.content.slice(0, CONTENT_SHOWN_MAX))}</pre>`);
    }
  } else if (Object.keys(input).length) {
    lines.push(
      `<pre>${escapeHtml(JSON.stringify(input, null, 1).slice(0, COMMAND_SHOWN_MAX))}</pre>`
    );
  }
  if (options.decisionReason)
    lines.push(`<i>${escapeHtml(String(options.decisionReason).slice(0, REASON_SHOWN_MAX))}</i>`);
  lines.push('', i18n.t('keyboards.permissionHint'));
  return lines.join('\n');
}
