import { describe, expect, it } from 'vitest';
import { LANGUAGE_PROFILES, LANGUAGES } from '../../constants/i18n';
import { CATALOGUES } from '../catalogues';
import { EN_SECTIONS } from '../en';
import type { CatalogueEntry } from '../types';
import { UK_SECTIONS } from '../uk';

const PLACEHOLDER_RE = /\{(\w+)\}/g;
const ALL_SECTIONS = { en: EN_SECTIONS, uk: UK_SECTIONS } as const;

/** The placeholders of an entry (every plural form), sorted. */
function placeholders(entry: CatalogueEntry): string[] {
  const texts = typeof entry === 'string' ? [entry] : Object.values(entry);
  const names = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(PLACEHOLDER_RE)) names.add(match[1]);
  return [...names].sort();
}

describe('message catalogues', () => {
  it('has every language of the settings', () => {
    expect(Object.keys(CATALOGUES).sort()).toEqual([...LANGUAGES].sort());
  });

  it.each(LANGUAGES)('%s: each key lives in its own section, once', (language) => {
    const sections = ALL_SECTIONS[language] as Record<string, Record<string, CatalogueEntry>>;
    let total = 0;
    for (const [section, entries] of Object.entries(sections)) {
      for (const key of Object.keys(entries)) expect(key.startsWith(`${section}.`)).toBe(true);
      total += Object.keys(entries).length;
    }
    expect(Object.keys(CATALOGUES[language])).toHaveLength(total);
  });

  it.each(LANGUAGES)('%s: the same keys as English', (language) => {
    expect(Object.keys(CATALOGUES[language]).sort()).toEqual(Object.keys(CATALOGUES.en).sort());
  });

  it.each(LANGUAGES)('%s: the same placeholders and entry kinds as English', (language) => {
    for (const [key, english] of Object.entries(CATALOGUES.en)) {
      const entry = CATALOGUES[language][key as keyof typeof CATALOGUES.en];
      expect({ key, kind: typeof entry }).toEqual({ key, kind: typeof english });
      expect({ key, placeholders: placeholders(entry) }).toEqual({
        key,
        placeholders: placeholders(english),
      });
    }
  });

  it.each(LANGUAGES)('%s: plural entries have every form of the language', (language) => {
    const needed = new Intl.PluralRules(LANGUAGE_PROFILES[language].locale)
      .resolvedOptions()
      .pluralCategories.filter((category) => category !== 'zero' && category !== 'two');
    for (const [key, entry] of Object.entries(CATALOGUES[language])) {
      if (typeof entry === 'string') continue;
      for (const category of needed)
        expect({ key, category, present: category in entry }).toEqual({
          key,
          category,
          present: true,
        });
    }
  });

  it.each(LANGUAGES)('%s: no entry is empty', (language) => {
    for (const [key, entry] of Object.entries(CATALOGUES[language]))
      for (const text of typeof entry === 'string' ? [entry] : Object.values(entry))
        expect({ key, empty: text.trim() === '' }).toEqual({ key, empty: false });
  });
});
