import type { language as en } from '../en/language';
import type { SectionOf } from '../types';

/** Ukrainian: /language. */
export const language: SectionOf<typeof en> = {
  'language.ownName': 'Українська',
  'language.menu': '🌐 Мова чату: <b>{language}</b>\n<i>Або текстом: /language en | uk</i>',
  'language.changed': '🌐 Мова чату: {language}',
  'language.usage': 'ℹ️ /language en | uk',
  'language.notSaved': '⚠️ Мова не збереглася: {error}',
};
