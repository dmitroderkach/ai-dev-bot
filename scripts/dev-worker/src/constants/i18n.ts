/** The chat languages (`/language`, state/settings.json `shared.language`); each has a message catalogue (src/i18n). */
export const LANGUAGES = ['en', 'uk'] as const;
export type Language = (typeof LANGUAGES)[number];

/** The language of a chat that never chose one (the owner's decision, 2026-12-06). */
export const DEFAULT_LANGUAGE: Language = 'en';

/** What a chat language means outside the catalogues. */
export interface LanguageProfile {
  /** The flag on its /language button (its own name is the catalogue's `language.ownName`). */
  flag: string;
  /** Its name in English, for Claude (the system prompts, the notes the code adds). */
  englishName: string;
  /** Dates and times in the chat (Intl). */
  locale: string;
  /** Google Text-to-Speech language code (Chirp 3 HD voices `<code>-Chirp3-HD-<name>`, Gemini-TTS). */
  ttsLanguage: string;
  /** AWS Transcribe language code (the fallback speech to text; one of its language identification options). */
  transcribeLanguage: string;
  /** What the transcription prompt calls a mix with other languages, kept as spoken. */
  mixedSpeech: string;
}

export const LANGUAGE_PROFILES: Record<Language, LanguageProfile> = {
  en: {
    flag: '🇬🇧',
    englishName: 'English',
    locale: 'en-GB',
    ttsLanguage: 'en-US',
    transcribeLanguage: 'en-US',
    mixedSpeech: 'words of other languages',
  },
  uk: {
    flag: '🇺🇦',
    englishName: 'Ukrainian',
    locale: 'uk-UA',
    ttsLanguage: 'uk-UA',
    transcribeLanguage: 'uk-UA',
    mixedSpeech: 'surzhyk',
  },
};

/** Every supported language, `first` first (the chat language before the others the owner may also speak). */
export function languagesFrom(first: Language): Language[] {
  return [first, ...LANGUAGES.filter((language) => language !== first)];
}

/** Note for Claude when the owner switches the chat language in a running session (its system prompt has the old one). */
export function languageChangedNote(language: Language): string {
  const name = LANGUAGE_PROFILES[language].englishName;
  return `[The owner switched the chat language to ${name}: from now on your chat answers (and <voice> blocks) are in ${name}.]`;
}

/**
 * Note for Claude on every owner message (both lanes): the chat language, so an answer follows /language and not the
 * language the owner writes in or the one earlier turns of a resumed session used (the owner saw the fast lane keep
 * answering in Ukrainian with the chat language English, 2026-12-06).
 */
export function chatLanguageNote(language: Language): string {
  const name = LANGUAGE_PROFILES[language].englishName;
  return `[Chat language: ${name}. Answer in ${name}, whatever language this message or earlier turns are in.]`;
}
