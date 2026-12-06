import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_PROFILES,
  LANGUAGES,
  type Language,
} from '../../constants/i18n';
import { registerTestLanguage, TEST_LANGUAGE } from '../../test-utils';
import { catalogueOf } from '../catalogues';
import type { CatalogueEntry } from '../types';

const PLACEHOLDER_RE = /\{(\w+)\}/g;

/** The placeholders of an entry (every plural form), sorted. */
function placeholders(entry: CatalogueEntry): string[] {
  const texts = typeof entry === 'string' ? [entry] : Object.values(entry);
  const names = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(PLACEHOLDER_RE)) names.add(match[1]);
  return [...names].sort();
}

/** Every check of a catalogue against the default one (each registered language, the test-only one too). */
function checkCatalogue(language: Language): void {
  const catalogue = catalogueOf(language);
  const reference = catalogueOf(DEFAULT_LANGUAGE);
  // Each key lives in its own section, once
  let total = 0;
  for (const [section, entries] of Object.entries(LANGUAGE_PROFILES[language].catalogue)) {
    for (const key of Object.keys(entries)) expect(key.startsWith(`${section}.`)).toBe(true);
    total += Object.keys(entries).length;
  }
  expect(Object.keys(catalogue)).toHaveLength(total);
  // The same keys, entry kinds and placeholders as the default language
  expect(Object.keys(catalogue).sort()).toEqual(Object.keys(reference).sort());
  for (const [key, expected] of Object.entries(reference)) {
    const entry = catalogue[key as keyof typeof reference];
    expect({ key, kind: typeof entry }).toEqual({ key, kind: typeof expected });
    expect({ key, placeholders: placeholders(entry) }).toEqual({
      key,
      placeholders: placeholders(expected),
    });
  }
  // Plural entries have every form of the language (Intl.PluralRules of its locale)
  const needed = new Intl.PluralRules(LANGUAGE_PROFILES[language].locale).resolvedOptions()
    .pluralCategories;
  for (const [key, entry] of Object.entries(catalogue)) {
    if (typeof entry === 'string') continue;
    for (const category of needed)
      expect({ key, category, present: category in entry }).toEqual({
        key,
        category,
        present: true,
      });
  }
  // No entry is empty
  for (const [key, entry] of Object.entries(catalogue))
    for (const text of typeof entry === 'string' ? [entry] : Object.values(entry))
      expect({ key, empty: text.trim() === '' }).toEqual({ key, empty: false });
}

describe('message catalogues', () => {
  it('the default language is registered', () => {
    expect(LANGUAGES).toContain(DEFAULT_LANGUAGE);
    expect(new Set(LANGUAGES).size).toBe(LANGUAGES.length);
  });

  it.each(LANGUAGES)(
    '%s: like the default catalogue (keys, kinds, placeholders, plurals)',
    (language) => checkCatalogue(language)
  );

  describe('a language added to the registry', () => {
    let unregister: () => void;

    beforeEach(() => {
      unregister = registerTestLanguage();
    });

    afterEach(() => unregister());

    it('is checked like the others, with no code change', () => {
      expect(LANGUAGES).toContain(TEST_LANGUAGE.CODE);
      checkCatalogue(TEST_LANGUAGE.CODE);
      expect(catalogueOf(TEST_LANGUAGE.CODE)['language.changed']).toBe(
        `${TEST_LANGUAGE.MARKER}${catalogueOf(DEFAULT_LANGUAGE)['language.changed']}`
      );
    });
  });
});
