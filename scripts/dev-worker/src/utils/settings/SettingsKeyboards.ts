/**
 * The settings commands' buttons and texts, without side effects: /mode, /model, /effort (with the fast lane's lane
 * switch) and /compact's lane choice, in the chat language.
 */
import { DEFAULT_MODE, LANES, MODES, type LaneCode } from '../../constants/chat';
import type { Translator } from '../../i18n/Translator';
import type { ModelChoice } from '../../types/chat';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
import { buttonText } from '../telegram/Buttons';
import { callbackData, escapeHtml } from '../telegram/TelegramFormat';

export function modeKeyboard(i18n: Translator, current: string): InlineKeyboard {
  return {
    inline_keyboard: Object.entries(MODES).map(([name, mode]) => [
      {
        text: `${name === current ? '✓ ' : ''}${mode.emoji} ${mode.label}${name === DEFAULT_MODE ? ` ${i18n.t('keyboards.modeDefault')}` : ''}`,
        callback_data: callbackData('mode', name),
      },
    ]),
  };
}

export function modeText(i18n: Translator, current: string): string {
  return [
    i18n.t('keyboards.modeCurrent', { emoji: MODES[current].emoji, mode: current }),
    '',
    ...Object.entries(MODES).map(
      ([name, mode]) => `${mode.emoji} <b>${name}</b>: ${escapeHtml(i18n.t(mode.about))}`
    ),
    '',
    i18n.t('keyboards.modeHint'),
  ].join('\n');
}

/**
 * `/model` buttons: one per model (by index: model ids can be long), the current one marked. `lane` (the fast lane's
 * lane switch) goes into the callback data as its value.
 */
export function modelKeyboard(
  models: readonly ModelChoice[],
  current: string,
  { lane }: { lane?: LaneCode } = {}
): InlineKeyboard {
  return {
    inline_keyboard: models.map((model, i) => [
      {
        text: buttonText(
          `${model.value === current ? '✓ ' : ''}${model.displayName || model.value}`
        ),
        callback_data: lane
          ? callbackData('model', String(i), lane)
          : callbackData('model', String(i)),
      },
    ]),
  };
}

export function modelText(
  i18n: Translator,
  models: readonly ModelChoice[],
  current: string,
  { header = i18n.t('keyboards.modelHeader') }: { header?: string } = {}
): string {
  return [
    `${header}: <b>${escapeHtml(current)}</b>`,
    '',
    ...models.map(
      (model) =>
        `<b>${escapeHtml(model.displayName || model.value)}</b> <code>${escapeHtml(model.value)}</code>${model.description ? `\n${escapeHtml(model.description)}` : ''}`
    ),
    '',
    i18n.t('keyboards.modelHint'),
  ].join('\n');
}

/**
 * `/effort` buttons: the levels the model supports and "default" (the model's own), the current one marked. `lane`:
 * as in modelKeyboard.
 */
export function effortKeyboard(
  i18n: Translator,
  levels: readonly string[],
  current: string | null,
  { lane }: { lane?: LaneCode } = {}
): InlineKeyboard {
  const mark = (level: string) => (level === current ? '✓ ' : '');
  const data = (level: string) =>
    lane ? callbackData('effort', level, lane) : callbackData('effort', level);
  return {
    inline_keyboard: [
      levels.map((level) => ({ text: `${mark(level)}${level}`, callback_data: data(level) })),
      [
        {
          text: `${current ? '' : '✓ '}${i18n.t('settings.modelDefault')}`,
          callback_data: data('default'),
        },
      ],
    ],
  };
}

/** The lane switch under the fast lane's `/model` and `/effort` buttons: shows the other lane's setting. */
export function laneSwitchRow(i18n: Translator, kind: string, lane: LaneCode): InlineButton[] {
  const other: LaneCode = lane === 'w' ? 'f' : 'w';
  return [
    {
      text: i18n.t('keyboards.showFor', {
        emoji: LANES[other].emoji,
        lane: i18n.t(LANES[other].name),
      }),
      callback_data: callbackData(kind, 'show', other),
    },
  ];
}

/** `/compact`'s lane switch (`cmp:<lane>[:<token>]`). */
export function compactKeyboard(i18n: Translator, token: string | null = null): InlineKeyboard {
  const button = (lane: LaneCode, label: string) => ({
    text: `${LANES[lane].emoji} ${label}`,
    callback_data: callbackData('cmp', lane, ...(token ? [token] : [])),
  });
  return {
    inline_keyboard: [
      [
        button('f', i18n.t('keyboards.compactFastLane')),
        button('w', i18n.t('settings.laneWorker')),
      ],
    ],
  };
}
