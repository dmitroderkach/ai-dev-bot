import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LANGUAGE } from '../../constants/i18n';
import { createTestContainer } from '../../test-utils';
import { Translator, fill } from '../Translator';

const UKRAINIAN = 'Українська';

describe('Translator', () => {
  let translator: Translator;

  beforeEach(() => {
    const container = createTestContainer();
    container.bind(Translator).toSelf();
    translator = container.get(Translator);
  });

  it('speaks English by default', () => {
    expect(translator.current).toBe(DEFAULT_LANGUAGE);
    expect(translator.current).toBe('en');
    expect(translator.t('language.changed', { language: 'English' })).toBe(
      '🌐 Chat language: English'
    );
    expect(translator.locale).toBe('en-GB');
  });

  it('follows the language it is given', () => {
    translator.setLanguage('uk');
    expect(translator.t('language.changed', { language: UKRAINIAN })).toBe(
      `🌐 Мова чату: ${UKRAINIAN}`
    );
    expect(translator.profile.ttsLanguage).toBe('uk-UA');
    expect(translator.locale).toBe('uk-UA');
  });

  it('falls back to English for a missing or unknown language', () => {
    translator.setLanguage('uk');
    translator.setLanguage('pl');
    expect(translator.current).toBe('en');
    translator.setLanguage('uk');
    translator.setLanguage(undefined);
    expect(translator.current).toBe('en');
  });

  it('accepts a language in any case and with spaces', () => {
    translator.setLanguage(' UK ');
    expect(translator.current).toBe('uk');
  });

  it('fills placeholders and leaves unknown ones as they are', () => {
    expect(fill('{a} and {b}, {c}', { a: 1, b: 'two' })).toBe('1 and two, {c}');
    expect(fill('no placeholders')).toBe('no placeholders');
  });
});
