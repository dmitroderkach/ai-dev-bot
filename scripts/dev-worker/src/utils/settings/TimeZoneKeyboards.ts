/** `/timezone`'s city buttons, without side effects. */
import { BUTTON_TEXT_MAX } from '../../constants/chat';
import type { InlineKeyboard } from '../../types/telegram';
import { CALLBACK_DATA_MAX, callbackData } from '../telegram/TelegramFormat';
import type { TimeZoneChoice } from './TimeZones';

/** `/timezone` city buttons: "<place> · <IANA zone>" per choice. */
export function timeZoneKeyboard(id: string, choices: TimeZoneChoice[]): InlineKeyboard {
  return {
    inline_keyboard: choices.map((choice, i) => [
      {
        text: `${choice.label} · ${choice.timeZone}`.slice(0, BUTTON_TEXT_MAX),
        callback_data: callbackData('tz', id, String(i)),
      },
    ]),
  };
}

/**
 * `/timezone` city buttons with the zone itself in the callback data (`tz:z:<IANA zone>`): no state between the
 * question and the press (the fast lane's invocation may have ended by then).
 */
export function timeZoneZoneKeyboard(choices: TimeZoneChoice[]): InlineKeyboard {
  return {
    inline_keyboard: choices
      .filter((choice) => Buffer.byteLength(`f|tz:z:${choice.timeZone}`) <= CALLBACK_DATA_MAX)
      .map((choice) => [
        {
          text: `${choice.label} · ${choice.timeZone}`.slice(0, BUTTON_TEXT_MAX),
          callback_data: callbackData('tz', 'z', choice.timeZone),
        },
      ]),
  };
}
