import type { Language } from '../constants/i18n';
import { Translator } from '../i18n/Translator';

/** A real Translator in `language` (English by default), for the classes and functions that write chat texts. */
export function createTranslator(language: Language = 'en'): Translator {
  const translator = new Translator();
  translator.setLanguage(language);
  return translator;
}
