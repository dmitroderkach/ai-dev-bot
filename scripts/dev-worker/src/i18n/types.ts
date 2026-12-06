import type { EN_SECTIONS } from './en';

/**
 * Message catalogues: one per language (`<code>/`, its entry in src/constants/i18n.ts), one entry per phrase, a key
 * `<section>.<name>` (the section is the file under the language's folder). An entry is a text with `{name}`
 * placeholders, or plural forms picked by `{count}` (Intl.PluralRules of the language's locale: every category it
 * has, e.g. English `one` / `other`, Ukrainian also `few` / `many`).
 */
export interface PluralForms {
  readonly one: string;
  readonly other: string;
  readonly zero?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
}

export type CatalogueEntry = string | PluralForms;

/** The placeholder names of a text: `'{a} and {b}'` → `'a' | 'b'`. */
export type Placeholders<S> = S extends `${string}{${infer Name}}${infer Rest}`
  ? Name | Placeholders<Rest>
  : never;

/** The placeholders of an entry (every plural form), without `count` for plural forms (given apart). */
export type EntryPlaceholders<E> = E extends string
  ? Placeholders<E>
  : E extends PluralForms
    ? Exclude<Placeholders<E[keyof E]>, 'count'>
    : never;

/** A value put in place of a placeholder. */
export type ParamValue = string | number;

/** The parameters of an entry: none, or an object with every placeholder. */
export type ParamsArgs<E> = [EntryPlaceholders<E>] extends [never]
  ? []
  : [params: Record<EntryPlaceholders<E>, ParamValue>];

/**
 * A section of another language: the same keys as the English one (`T`), a text where it has a text, plural forms
 * where it has plural forms (the placeholders are checked by the catalogue test).
 */
export type SectionOf<T> = { readonly [K in keyof T]: T[K] extends string ? string : PluralForms };

/** A language's catalogue by section: the sections of the English one (the default), each with its keys. */
export type CatalogueSections = {
  readonly [S in keyof typeof EN_SECTIONS]: SectionOf<(typeof EN_SECTIONS)[S]>;
};
