import {
  DEFAULT_LANGUAGE,
  LANGUAGE_PROFILES,
  LANGUAGES,
  type Language,
  type LanguageProfile,
} from '../constants/i18n';
import type { CatalogueEntry, CatalogueSections, PluralForms } from '../i18n/types';

/** A third chat language for the tests: what a real one registers (constants/i18n.ts), its texts marked. */
export const TEST_LANGUAGE = {
  CODE: 'xx' as Language,
  /** Every text of its catalogue: the default catalogue's text after this marker. */
  MARKER: '[xx] ',
  OWN_NAME: 'Testish',
  ENGLISH_NAME: 'Testlandic',
  FLAG: '🏳️',
  /** A locale with the plural categories of the copied (English) plural forms. */
  LOCALE: 'en-GB',
  TTS: 'xx-XX',
  TRANSCRIBE: 'xx-TT',
  MIXED_SPEECH: 'test-mix',
} as const;

const mark = (text: string): string => `${TEST_LANGUAGE.MARKER}${text}`;

const marked = (entry: CatalogueEntry): CatalogueEntry =>
  typeof entry === 'string'
    ? mark(entry)
    : (Object.fromEntries(
        Object.entries(entry).map(([form, text]) => [form, mark(String(text))])
      ) as unknown as PluralForms);

/** The default catalogue with every text marked; its own name and flag its own. */
function testCatalogue(): CatalogueSections {
  const sections = Object.entries(LANGUAGE_PROFILES[DEFAULT_LANGUAGE].catalogue).map(
    ([section, entries]) => [
      section,
      Object.fromEntries(
        Object.entries(entries as Record<string, CatalogueEntry>).map(([key, entry]) => [
          key,
          marked(entry),
        ])
      ),
    ]
  );
  const catalogue = Object.fromEntries(sections) as Record<string, Record<string, CatalogueEntry>>;
  catalogue.language['language.ownName'] = TEST_LANGUAGE.OWN_NAME;
  catalogue.language['language.flag'] = TEST_LANGUAGE.FLAG;
  return catalogue as unknown as CatalogueSections;
}

/**
 * Test seam of the registry: registers TEST_LANGUAGE (its entry and its catalogue) the way a real language is
 * registered, so the code under test sees it with no change; returns the function that removes it again (call it in
 * afterEach). Tests only.
 */
export function registerTestLanguage(): () => void {
  const profile: LanguageProfile = {
    catalogue: testCatalogue(),
    englishName: TEST_LANGUAGE.ENGLISH_NAME,
    locale: TEST_LANGUAGE.LOCALE,
    ttsLanguage: TEST_LANGUAGE.TTS,
    transcribeLanguage: TEST_LANGUAGE.TRANSCRIBE,
    mixedSpeech: TEST_LANGUAGE.MIXED_SPEECH,
  };
  const profiles = LANGUAGE_PROFILES as Record<Language, LanguageProfile>;
  const codes = LANGUAGES as Language[];
  profiles[TEST_LANGUAGE.CODE] = profile;
  codes.push(TEST_LANGUAGE.CODE);
  return () => {
    delete profiles[TEST_LANGUAGE.CODE];
    codes.splice(codes.indexOf(TEST_LANGUAGE.CODE), 1);
  };
}
