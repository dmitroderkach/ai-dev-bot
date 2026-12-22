/**
 * The settings commands' buttons and texts, without side effects: /mode, /model, /effort (with the fast lane's lane
 * switch) and /compact's lane choice, in the chat language.
 */
import { DEFAULT_MODE, LANES, MODES, type LaneCode } from '../../constants/chat';
import type { Translator } from '../../i18n/Translator';
import type { ModelChoice } from '../../types/chat';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
import { shortModelName } from '../claude/ModelNames';
import { buttonText } from '../telegram/Buttons';
import { callbackData, escapeHtml } from '../telegram/TelegramFormat';

/** The `/model` button that shows the previous versions (its callback id). */
export const MODEL_PREVIOUS = 'previous';
const VERSIONS_PER_ROW = 3;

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

/** An alias with the model it stands for: `opus (claude-opus-5-6)`; anything else as it is. */
export function modelWithVersion(model: string, resolved: Record<string, string>): string {
  const id = resolved[model];
  return id && id !== model ? `${model} (${id})` : model;
}

/** A model's version alone: `5.6` of `claude-opus-5-6` (the button has the family already). */
const versionOf = (id: string): string => shortModelName(id).replace(/^[a-z]+ (?=\d)/, '');

/** What the `/model` view is about. */
export interface ModelViewOptions {
  /** The lane the buttons set (the lane switch): in their callback data. */
  lane: LaneCode;
  /** The aliases' models, as far as known. */
  resolved: Record<string, string>;
}

/**
 * `/model` buttons: one per alias (by index) with the version it stands for, the current one marked, and the way to the
 * previous versions.
 */
export function modelKeyboard(
  i18n: Translator,
  models: readonly ModelChoice[],
  current: string,
  { lane, resolved }: ModelViewOptions
): InlineKeyboard {
  return {
    inline_keyboard: [
      ...models.map(({ value, displayName }, i) => [
        {
          text: buttonText(
            `${value === current ? '✓ ' : ''}${displayName || value}${resolved[value] ? ` (${versionOf(resolved[value])})` : ''}`
          ),
          callback_data: callbackData('model', String(i), lane),
        },
      ]),
      [
        {
          text: buttonText(i18n.t('keyboards.modelPrevious')),
          callback_data: callbackData('model', MODEL_PREVIOUS, lane),
        },
      ],
    ],
  };
}

/** The previous versions' buttons, a family after another, and the way back to the aliases. */
export function previousModelsKeyboard(
  i18n: Translator,
  families: readonly (readonly string[])[],
  current: string,
  lane: LaneCode
): InlineKeyboard {
  const button = (id: string) => {
    const name = shortModelName(id);
    return {
      text: buttonText(
        `${id === current ? '✓ ' : ''}${name.charAt(0).toUpperCase()}${name.slice(1)}`
      ),
      callback_data: callbackData('model', id, lane),
    };
  };
  const rows = families.flatMap((versions) =>
    Array.from({ length: Math.ceil(versions.length / VERSIONS_PER_ROW) }, (_, row) =>
      versions.slice(row * VERSIONS_PER_ROW, (row + 1) * VERSIONS_PER_ROW).map(button)
    )
  );
  return {
    inline_keyboard: [
      ...rows,
      [
        {
          text: buttonText(i18n.t('keyboards.modelBack')),
          callback_data: callbackData('model', 'show', lane),
        },
      ],
    ],
  };
}

export function modelText(
  i18n: Translator,
  models: readonly ModelChoice[],
  current: string,
  { header, resolved }: { header: string; resolved: Record<string, string> }
): string {
  return [
    `${header}: <b>${escapeHtml(modelWithVersion(current, resolved))}</b>`,
    '',
    ...models.map(
      ({ value, displayName, description }) =>
        `<b>${escapeHtml(displayName || value)}</b> <code>${escapeHtml(value)}</code>${resolved[value] ? ` (${escapeHtml(resolved[value])})` : ''}${description ? `\n${escapeHtml(description)}` : ''}`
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
