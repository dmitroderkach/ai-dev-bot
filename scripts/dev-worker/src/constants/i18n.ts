import { EN_SECTIONS } from '../i18n/en';
import { PL_SECTIONS } from '../i18n/pl';
import type { CatalogueSections } from '../i18n/types';
import { UK_SECTIONS } from '../i18n/uk';

/** What a chat language is: its catalogue and what it means outside the catalogue. */
export interface LanguageProfile {
  /** Its message catalogue by section (src/i18n/<code>/): every chat text, its own name and its flag. */
  catalogue: CatalogueSections;
  /** Its name in English, for Claude (the system prompts, the notes the code adds, the transcription prompt). */
  englishName: string;
  /** Dates, times and plural forms in the chat (Intl). */
  locale: string;
  /** Google Text-to-Speech language code (Chirp 3 HD voices `<code>-Chirp3-HD-<name>`, Gemini-TTS). */
  ttsLanguage: string;
  /** AWS Transcribe language code (the fallback speech to text; one of its language identification options). */
  transcribeLanguage: string;
  /** What the transcription prompt calls a mix with other languages, kept as spoken. */
  mixedSpeech: string;
}

/**
 * The chat languages (`/language`, state/settings.json `shared.language`), each under its code: the single source of
 * the supported set. Everything else derives from it (the `/language` buttons and arguments, the bot menus, the speech
 * prompts and codes, the parity tests). Adding a language: its catalogue (src/i18n/<code>/), its entry here, and its
 * catalogue in the gate's modules/stack/lambda/gate_messages.py MESSAGES (docs/DEV_WORKER.md, "Chat language").
 */
const REGISTRY = {
  en: {
    catalogue: EN_SECTIONS,
    englishName: 'English',
    locale: 'en-GB',
    ttsLanguage: 'en-US',
    transcribeLanguage: 'en-US',
    mixedSpeech: 'words of other languages',
  },
  uk: {
    catalogue: UK_SECTIONS,
    englishName: 'Ukrainian',
    locale: 'uk-UA',
    ttsLanguage: 'uk-UA',
    transcribeLanguage: 'uk-UA',
    mixedSpeech: 'surzhyk',
  },
  pl: {
    catalogue: PL_SECTIONS,
    englishName: 'Polish',
    locale: 'pl-PL',
    ttsLanguage: 'pl-PL',
    transcribeLanguage: 'pl-PL',
    mixedSpeech: 'words of other languages, Ukrainian or English terms',
  },
} satisfies Record<string, LanguageProfile>;

export type Language = keyof typeof REGISTRY;

export const LANGUAGE_PROFILES: Readonly<Record<Language, LanguageProfile>> = REGISTRY;

/** The codes of the chat languages, in the registry's order (the /language buttons, the bot menus). */
export const LANGUAGES: readonly Language[] = Object.keys(REGISTRY) as Language[];

/** The language of a chat that never chose one (the owner's decision, 2026-12-06). */
export const DEFAULT_LANGUAGE: Language = 'en';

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

/**
 * The fast lane's per-message note: also the texts its tools show in the chat (dev-bot shows a hand-over's task and
 * context as they are; the owner saw a Ukrainian hand-over in a Polish chat, 2026-12-06).
 */
export function fastLaneLanguageNote(language: Language): string {
  const name = LANGUAGE_PROFILES[language].englishName;
  return `[Chat language: ${name}. Answer in ${name}, whatever language this message or earlier turns are in; the task, context and reason you give hand_over or stop_worker are shown in the chat, so write them in ${name} too (the owner's own words only inside quotes).]`;
}
