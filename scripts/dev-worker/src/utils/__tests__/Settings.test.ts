import { describe, expect, it } from 'vitest';
import {
  changedSettings,
  controlText,
  describeControl,
  modelChoices,
  resolveSettings,
  settingsUpdate,
  splitControl,
  splitLane,
  typedModel,
  validControl,
} from '../Settings';
import { createTranslator } from '../../test-utils';

const ONE_M = 1000000;
const LONG_ID = 'x'.repeat(65);

describe('Settings', () => {
  it.each([
    ['opus-5-5', 'claude-opus-5-5'],
    ['Opus-5-5[1m]', 'claude-opus-5-5[1m]'],
    ['claude-opus-5-5', 'claude-opus-5-5'],
    ['opus', 'opus'],
    ['opusplan', 'opusplan'],
    ['opus 5-5', null],
    ['', null],
  ])('typedModel(%s): %s', (typed, model) => {
    expect(typedModel(typed)).toBe(model);
  });

  it.each([
    ['worker claude-opus-5-5', 'w', 'claude-opus-5-5'],
    ['Воркер opus', 'w', 'opus'],
    ['workera opus', 'w', 'opus'],
    ['lambda', 'f', ''],
    ['fast  sonnet', 'f', 'sonnet'],
    ['лямбда sonnet', 'f', 'sonnet'],
    ['lambdę sonnet', 'f', 'sonnet'],
    [' opus ', null, 'opus'],
    ['', null, ''],
  ])('splitLane(%s): the lane %s and "%s"', (argument, lane, rest) => {
    expect(splitLane(argument)).toEqual({ lane, rest });
  });

  it('resolveSettings: settings.json first, then the old meta.json, then the defaults', () => {
    expect(resolveSettings(null, null)).toEqual({
      fastLane: { model: 'sonnet', effort: 'low', autoCompactWindow: null },
      worker: { model: 'opus', effort: null, mode: 'bypass', autoCompactWindow: ONE_M },
      shared: {
        timeZone: 'Europe/Warsaw',
        language: 'en',
        voiceMode: undefined,
        voiceName: undefined,
        voiceModel: undefined,
      },
    });
    const meta = {
      model: 'fable',
      effort: 'high',
      mode: 'plan',
      timeZone: 'Europe/Kyiv',
      voiceMode: 'on',
    };
    const fromMeta = resolveSettings({}, meta);
    expect(fromMeta.worker).toEqual({
      model: 'fable',
      effort: 'high',
      mode: 'plan',
      autoCompactWindow: ONE_M,
    });
    expect(fromMeta.shared.timeZone).toBe('Europe/Kyiv');
    expect(fromMeta.shared.voiceMode).toBe('on');
    const file = {
      fastLane: { model: 'haiku', effort: null },
      worker: { model: 'opus', effort: null, mode: 'manual' },
      shared: { timeZone: 'Mars/Base' },
    };
    const fromFile = resolveSettings(file, meta);
    expect(fromFile.fastLane).toEqual({ model: 'haiku', effort: null, autoCompactWindow: null });
    expect(fromFile.worker).toEqual({
      model: 'opus',
      effort: null,
      mode: 'manual',
      autoCompactWindow: ONE_M,
    });
    expect(fromFile.shared.timeZone).toBe('Europe/Warsaw');
    expect(fromFile.shared.language).toBe('en');
    expect(resolveSettings({ shared: { language: 'uk' } }, null).shared.language).toBe('uk');
    expect(resolveSettings({ shared: { language: 'de' } }, null).shared.language).toBe('en');
    expect(settingsUpdate('w', { mode: 'auto' })(file).worker).toEqual({
      model: 'opus',
      effort: null,
      mode: 'auto',
    });
  });

  it('validControl: only known keys with valid values; controlText is the same command', () => {
    expect(
      validControl({
        model: 'opus',
        effort: 'default',
        mode: 'auto',
        timeZone: 'Europe/Kyiv',
        voiceMode: 'on',
        voiceName: 'Kore',
        voiceModel: 'flash38',
        evil: 'rm -rf /',
      })
    ).toEqual({
      model: 'opus',
      effort: null,
      mode: 'auto',
      timeZone: 'Europe/Kyiv',
      voiceMode: 'on',
      voiceName: 'Kore',
      voiceModel: 'flash38',
    });
    // A retired model's key (a control queued before the update): its 3.8 replacement; an unknown one: dropped
    expect(validControl({ voiceModel: 'flash31' })).toEqual({ voiceModel: 'lite38' });
    expect(validControl({ voiceModel: 'pro' })).toEqual({ voiceModel: 'flash38' });
    expect(validControl({ voiceModel: 'gemini-9' })).toBeNull();
    expect(validControl({ model: 'opus; rm', mode: 'god', timeZone: 'x' })).toBeNull();
    expect(validControl(null)).toBeNull();
    expect(controlText({ model: 'haiku' })).toBe('/model haiku');
    expect(controlText({ effort: null })).toBe('/effort default');
    expect(controlText({ timeZone: 'Europe/Kyiv' })).toBe('/timezone Europe/Kyiv');
    expect(controlText({ voiceModel: 'pro' })).toBe('/voice');
    expect(describeControl(createTranslator(), { model: 'opus', effort: null })).toBe(
      'model opus, effort model default'
    );
    expect(describeControl(createTranslator('uk'), { model: 'opus', effort: null })).toBe(
      'модель opus, effort за замовчуванням моделі'
    );
    expect(describeControl(createTranslator(), { language: 'uk', timeZone: 'Europe/Kyiv' })).toBe(
      'language Українська, time zone Europe/Kyiv'
    );
    expect(describeControl(createTranslator('uk'), { language: 'en' })).toBe('мова English');
  });

  it("modelChoices: the buttons' models with their descriptions in the chat language", () => {
    expect(modelChoices(createTranslator())[0]).toEqual({
      value: 'haiku',
      displayName: 'Haiku',
      description: 'the fastest, for short answers',
    });
    expect(modelChoices(createTranslator('uk'))[2].description).toBe(
      'найсильніша (дефолт воркера)'
    );
  });

  it('language control: a known language (code or name), shared, shown as /language', () => {
    expect(validControl({ language: 'uk' })).toEqual({ language: 'uk' });
    expect(validControl({ language: 'English' })).toEqual({ language: 'en' });
    expect(validControl({ language: 'de' })).toBeNull();
    expect(controlText({ language: 'uk' })).toBe('/language uk');
    expect(splitControl({ language: 'uk', model: 'opus' })).toEqual({
      session: { model: 'opus' },
      shared: { language: 'uk' },
      stopTask: null,
    });
  });

  it('splitControl: what the worker applies to its live session and what to its shared settings', () => {
    expect(
      splitControl({ model: 'haiku', effort: null, timeZone: 'Europe/Kyiv', voiceName: 'Kore' })
    ).toEqual({
      session: { model: 'haiku', effort: null },
      shared: { timeZone: 'Europe/Kyiv', voiceName: 'Kore' },
      stopTask: null,
    });
    expect(splitControl({ mode: 'plan' })).toEqual({
      session: { mode: 'plan' },
      shared: {},
      stopTask: null,
    });
    expect(splitControl({ model: '../../etc' })).toBeNull();
  });

  it('stopTask control: validated, split apart from the settings, shown as /background', () => {
    expect(validControl({ stopTask: 'b7x2k' })).toEqual({ stopTask: 'b7x2k' });
    expect(validControl({ stopTask: 'a/b' })).toBeNull();
    expect(validControl({ stopTask: LONG_ID })).toBeNull();
    expect(splitControl({ stopTask: 'b7x2k', model: 'opus' })).toEqual({
      session: { model: 'opus' },
      shared: {},
      stopTask: 'b7x2k',
    });
    expect(splitControl({ model: 'opus' })?.stopTask).toBeNull();
    expect(controlText({ stopTask: 'b7x2k' })).toBe('/background');
  });

  it('changedSettings: only the keys that differ, so the worker never writes back a whole section', () => {
    const previous = {
      worker: { model: 'opus', effort: 'high', mode: 'bypass' },
      shared: { timeZone: 'Europe/Warsaw' },
    };
    expect(changedSettings(previous, previous)).toEqual({});
    expect(
      changedSettings(
        {
          worker: { model: 'opus', effort: 'high', mode: 'auto' },
          shared: { timeZone: 'Europe/Warsaw' },
        },
        previous
      )
    ).toEqual({ worker: { mode: 'auto' } });
    expect(
      changedSettings({ worker: { effort: null }, shared: {} }, { worker: { effort: 'low' } })
    ).toEqual({
      worker: { effort: null },
    });
    expect(
      changedSettings({ worker: { model: 'opus' }, shared: { voiceMode: 'on' } }, null)
    ).toEqual({
      worker: { model: 'opus' },
      shared: { voiceMode: 'on' },
    });
  });
});
