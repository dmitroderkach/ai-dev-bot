import { LANGUAGE_PROFILES, LANGUAGES, type Language } from '../constants/i18n';
import { CATALOGUES } from './catalogues';

/** A language's own name ("English", the Ukrainian one in Ukrainian): its catalogue's `language.ownName`. */
export function languageName(language: Language): string {
  return CATALOGUES[language]['language.ownName'] as string;
}

/** The /language button of a language: its flag and own name. */
export function languageLabel(language: Language): string {
  return `${LANGUAGE_PROFILES[language].flag} ${languageName(language)}`;
}

/** A chat language from its code, English name or own name ("uk", "Ukrainian", its own name), or null. */
export function validLanguage(value: unknown): Language | null {
  const text = String(value ?? '')
    .trim()
    .toLowerCase();
  return (
    LANGUAGES.find((language) =>
      [
        language,
        languageName(language).toLowerCase(),
        LANGUAGE_PROFILES[language].englishName.toLowerCase(),
      ].includes(text)
    ) ?? null
  );
}
