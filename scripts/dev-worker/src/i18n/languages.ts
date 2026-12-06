import { LANGUAGE_PROFILES, LANGUAGES, type Language } from '../constants/i18n';
import { catalogueOf } from './catalogues';

/** A language's own name ("English", the Ukrainian one in Ukrainian): its catalogue's `language.ownName`. */
export function languageName(language: Language): string {
  return catalogueOf(language)['language.ownName'] as string;
}

/** A language's flag (its catalogue's `language.flag`): the /language buttons, the pinned status's first character. */
export function languageFlag(language: Language): string {
  return catalogueOf(language)['language.flag'] as string;
}

/** The /language button of a language: its flag and own name (both from its catalogue). */
export function languageLabel(language: Language): string {
  return `${languageFlag(language)} ${languageName(language)}`;
}

/** The codes as `/language` takes them ("en | uk | pl"): every registered language. */
export function languageCodes(): string {
  return LANGUAGES.join(' | ');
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
