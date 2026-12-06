import { injectable } from '../di/decorators';
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_PROFILES,
  type Language,
  type LanguageProfile,
} from '../constants/i18n';
import { catalogueOf, type MessageKey, type PluralKey, type TextKey, type EN } from './catalogues';
import { validLanguage } from './languages';
import type { ParamValue, ParamsArgs, PluralForms } from './types';

const PLACEHOLDER_RE = /\{(\w+)\}/g;

/** `{name}` placeholders of `text` filled from `params` (an unknown one stays as it is). */
export function fill(text: string, params: Record<string, ParamValue> = {}): string {
  return text.replace(PLACEHOLDER_RE, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole
  );
}

/**
 * The chat's texts in the chat language (state/settings.json `shared.language`, `/language`; English by default):
 * `t(key, params)` for a phrase of its catalogue (src/i18n/<code>, its registry entry), `plural(key, count)` for one
 * with plural forms. Each lane sets the language when it reads the settings and when the owner changes it.
 */
@injectable()
export class Translator {
  private language: Language = DEFAULT_LANGUAGE;

  /** The chat language now. */
  public get current(): Language {
    return this.language;
  }

  /** What the language means outside the catalogues: its name for Claude, the locale, the speech codes. */
  public get profile(): LanguageProfile {
    return LANGUAGE_PROFILES[this.language];
  }

  /** Locale for dates and times in the chat. */
  public get locale(): string {
    return this.profile.locale;
  }

  /** A language from the settings; anything else (missing, unknown) is the default. */
  public setLanguage(value: unknown): void {
    this.language = validLanguage(value) ?? DEFAULT_LANGUAGE;
  }

  /** The phrase `key` with its placeholders filled. */
  public t<K extends TextKey>(key: K, ...args: ParamsArgs<EN[K]>): string {
    return fill(this.entry(key) as string, args[0]);
  }

  /** The phrase `key` in the plural form for `count` (`{count}` is the number), its other placeholders filled. */
  public plural<K extends PluralKey>(key: K, count: number, ...args: ParamsArgs<EN[K]>): string {
    const forms = this.entry(key) as PluralForms;
    const category = new Intl.PluralRules(this.locale).select(count) as keyof PluralForms;
    return fill(forms[category] ?? forms.other, { ...(args[0] ?? {}), count });
  }

  private entry(key: MessageKey): string | PluralForms {
    return catalogueOf(this.language)[key];
  }
}
