import { LANGUAGE_PROFILES, type Language } from '../constants/i18n';
import type { EN_SECTIONS } from './en';
import type { CatalogueEntry, CatalogueSections, EntryPlaceholders, PluralForms } from './types';

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (
  value: infer I
) => void
  ? I
  : never;

/** Every English entry under its key (the sections merged): the key set and the placeholders of all languages. */
export type EN = UnionToIntersection<(typeof EN_SECTIONS)[keyof typeof EN_SECTIONS]>;
export type MessageKey = keyof EN & string;
/** A key of a plain phrase (Translator.t). */
export type TextKey = { [K in MessageKey]: EN[K] extends string ? K : never }[MessageKey];
/** A key of a plain phrase without placeholders (a key kept in a constant or a map, translated as it is). */
export type PlainTextKey = {
  [K in TextKey]: [EntryPlaceholders<EN[K]>] extends [never] ? K : never;
}[TextKey];
/** A key of a phrase with plural forms (Translator.plural). */
export type PluralKey = { [K in MessageKey]: EN[K] extends PluralForms ? K : never }[MessageKey];

export type Catalogue = Record<MessageKey, CatalogueEntry>;

/** The sections of a catalogue merged into one key → entry map. */
export function mergeSections(sections: Record<string, Record<string, CatalogueEntry>>): Catalogue {
  return Object.assign({}, ...Object.values(sections)) as Catalogue;
}

/** Each registered catalogue merged once (by its sections object, so a language added later gets its own). */
const MERGED = new Map<CatalogueSections, Catalogue>();

/** A language's catalogue (its registry entry's sections) as one key → entry map. */
export function catalogueOf(language: Language): Catalogue {
  const sections = LANGUAGE_PROFILES[language].catalogue;
  let catalogue = MERGED.get(sections);
  if (!catalogue) {
    catalogue = mergeSections(sections);
    MERGED.set(sections, catalogue);
  }
  return catalogue;
}
