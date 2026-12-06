import type { language as en } from '../en/language';
import type { SectionOf } from '../types';

/** Polish: /language. */
export const language: SectionOf<typeof en> = {
  'language.ownName': 'Polski',
  'language.flag': '🇵🇱',
  'language.menu': '🌐 Język czatu: <b>{language}</b>\n<i>Albo tekstem: /language {codes}</i>',
  'language.changed': '🌐 Język czatu: {language}',
  'language.usage': 'ℹ️ /language {codes}',
  'language.notSaved': '⚠️ Nie zapisano języka: {error}',
};
