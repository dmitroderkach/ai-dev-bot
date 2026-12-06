import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chatLanguageNote, DEFAULT_LANGUAGE } from '../../constants/i18n';
import { createTestContainer, registerTestLanguage, TEST_LANGUAGE } from '../../test-utils';
import { controlText, describeControl, validControl } from '../../utils/Settings';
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
    translator.setLanguage('de');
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

  describe('a language added to the registry (no code change)', () => {
    let unregister: () => void;
    const DAYS = 3;

    beforeEach(() => {
      unregister = registerTestLanguage();
    });

    afterEach(() => unregister());

    it('is a chat language: its texts, plural forms and locale', () => {
      for (const value of [
        TEST_LANGUAGE.CODE,
        TEST_LANGUAGE.OWN_NAME,
        TEST_LANGUAGE.ENGLISH_NAME,
      ]) {
        translator.setLanguage('en');
        translator.setLanguage(value);
        expect(translator.current).toBe(TEST_LANGUAGE.CODE);
      }
      expect(translator.t('language.changed', { language: TEST_LANGUAGE.OWN_NAME })).toBe(
        `${TEST_LANGUAGE.MARKER}🌐 Chat language: ${TEST_LANGUAGE.OWN_NAME}`
      );
      expect(translator.plural('scheduled.everyDays', DAYS)).toBe(
        `${TEST_LANGUAGE.MARKER}every ${DAYS} days`
      );
      expect(translator.locale).toBe(TEST_LANGUAGE.LOCALE);
      expect(chatLanguageNote(TEST_LANGUAGE.CODE)).toContain(
        `Answer in ${TEST_LANGUAGE.ENGLISH_NAME}`
      );
    });

    it('a control message for the worker takes it', () => {
      expect(validControl({ language: TEST_LANGUAGE.ENGLISH_NAME })).toEqual({
        language: TEST_LANGUAGE.CODE,
      });
      expect(controlText({ language: TEST_LANGUAGE.CODE })).toBe(`/language ${TEST_LANGUAGE.CODE}`);
      expect(describeControl(translator, { language: TEST_LANGUAGE.CODE })).toContain(
        TEST_LANGUAGE.OWN_NAME
      );
    });
  });
});
