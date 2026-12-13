/** `/voice`'s buttons and text, without side effects: the reply mode, the speech model, the voices, in the chat language. */
import { VOICE_MODE_ABOUT, VOICE_MODELS } from '../../constants/chat';
import type { Translator } from '../../i18n/Translator';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
import { inRows } from '../telegram/Buttons';
import { callbackData, escapeHtml } from '../telegram/TelegramFormat';

const ROW_OF_TWO = 2;
const ROW_OF_THREE = 3;

/** `/voice` keyboard: the reply mode, the speech model, the voices (current ones marked), samples and comparison. */
export function voiceKeyboard(
  i18n: Translator,
  voices: readonly string[],
  mode: string,
  current: string,
  model = 'chirp3'
): InlineKeyboard {
  const mark = (on: boolean) => (on ? '✓ ' : '');
  const rows: InlineButton[][] = [
    Object.keys(VOICE_MODE_ABOUT).map((name) => ({
      text: `${mark(name === mode)}${name}`,
      callback_data: callbackData('voice', 'mode', name),
    })),
  ];
  rows.push(
    ...inRows(
      Object.entries(VOICE_MODELS).map(([key, { label }]) => ({
        text: `${mark(key === model)}${label}`,
        callback_data: callbackData('voice', 'model', key),
      })),
      ROW_OF_TWO
    ),
    ...inRows(
      voices.map((name) => ({
        text: `${mark(name === current)}${name}`,
        callback_data: callbackData('voice', 'name', name),
      })),
      ROW_OF_THREE
    )
  );
  rows.push([
    { text: i18n.t('keyboards.voiceSamples'), callback_data: callbackData('voice', 'samples') },
    { text: i18n.t('keyboards.voiceCompare'), callback_data: callbackData('voice', 'compare') },
  ]);
  return { inline_keyboard: rows };
}

export function voiceText(
  i18n: Translator,
  mode: string,
  current: string,
  model = 'chirp3',
  usage = ''
): string {
  return [
    i18n.t('keyboards.voiceHeader', {
      mode: escapeHtml(mode),
      model: escapeHtml(VOICE_MODELS[model]?.label ?? model),
      voice: escapeHtml(current),
    }),
    ...(usage ? [escapeHtml(usage)] : []),
    '',
    ...Object.entries(VOICE_MODE_ABOUT).map(([name, about]) => `<b>${name}</b>: ${i18n.t(about)}`),
    '',
    ...Object.values(VOICE_MODELS).map(
      ({ label, about }) => `<b>${escapeHtml(label)}</b>: ${i18n.t(about)}`
    ),
    '',
    i18n.t('keyboards.voiceHint'),
  ].join('\n');
}
