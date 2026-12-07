import { beforeEach, describe, expect, it } from 'vitest';
import { MODES } from '../../../../constants/chat';
import { DEFAULT_LANGUAGE, languageChangedNote, type Language } from '../../../../constants/i18n';
import { SDK_MODES, WORKER_KEYS } from '../../../../constants/worker';
import { Translator } from '../../../../i18n/Translator';
import { createTestContainer } from '../../../../test-utils';
import type { ContextUsage } from '../../../../types/settings';
import { ownerReason } from '../../../../utils/OwnerErrorText';
import {
  AUTO_COMPACT_DEFAULTS,
  DEFAULT_TIME_ZONE,
  SETTINGS_KEY,
  WORKER_DEFAULT_MODEL,
} from '../../../../utils/Settings';
import { STATUS_KEY } from '../../../../utils/state/StatusView';
import { WorkerSettings } from '../WorkerSettings';
import {
  bindWorkerSettingsMocks,
  type WorkerSettingsFixture,
} from '../../__tests__/__mocks__/WorkerSettings.mock';

const KYIV = 'Europe/Kyiv';
const TOKYO = 'Asia/Tokyo';
const UKRAINIAN: Language = 'uk';
const POLISH: Language = 'pl';
const SONNET = 'sonnet';
const HAIKU = 'haiku';
const HIGH = 'high';
const LOW = 'low';
const VOICE_ON = 'on';
const VOICE_NAME = 'Ruth';
const K400 = 400000;
const K600 = 600000;
const THRESHOLD = 367000;
const PERCENTAGE = 12;
const REFUSED = new Error('refused');
/** A permission mode of Claude Code that /mode has no counterpart for. */
const SDK_ONLY_MODE = 'dontAsk';
const TOOL_USE_ID = 'toolu_1';

/** settings.json as the worker writes it at its first start (nothing set by the owner). */
const STARTED_FILE = {
  worker: { model: WORKER_DEFAULT_MODEL, effort: null, mode: 'bypass' },
  shared: { timeZone: DEFAULT_TIME_ZONE },
};

const USAGE: ContextUsage = {
  percentage: PERCENTAGE,
  rawMaxTokens: K400,
  autocompactSource: 'settings',
  autoCompactThreshold: THRESHOLD,
};

describe('WorkerSettings', () => {
  let fx: WorkerSettingsFixture;
  let settings: WorkerSettings;
  let i18n: Translator;

  const setUp = (objects: Record<string, unknown> = {}) => {
    const container = createTestContainer();
    fx = bindWorkerSettingsMocks(container, objects);
    settings = container.get(WorkerSettings);
    i18n = container.get(Translator);
  };

  beforeEach(() => setUp());

  describe('values with their defaults', () => {
    it('mode: bypass when none or an unknown one is set', () => {
      expect(settings.currentMode()).toBe('bypass');
      fx.state.patchMeta({ mode: 'nonsense' });
      expect(settings.currentMode()).toBe('bypass');
      fx.state.patchMeta({ mode: 'plan' });
      expect(settings.currentMode()).toBe('plan');
    });

    it('model: meta.json, else the worker model of the task', () => {
      expect(settings.modelName()).toBe(WORKER_DEFAULT_MODEL);
      expect(settings.workerModel).toBe(WORKER_DEFAULT_MODEL);
      fx.state.patchMeta({ model: SONNET });
      expect(settings.modelName()).toBe(SONNET);
    });

    it('time zone: a valid one from meta.json, else the default', () => {
      expect(settings.ownerTimeZone()).toBe(DEFAULT_TIME_ZONE);
      fx.state.patchMeta({ timeZone: 'Mars/Olympus' });
      expect(settings.ownerTimeZone()).toBe(DEFAULT_TIME_ZONE);
      fx.state.patchMeta({ timeZone: KYIV });
      expect(settings.ownerTimeZone()).toBe(KYIV);
    });

    it("auto-compact window: the owner's choice (null is auto), else the worker default", () => {
      expect(settings.workerAutoCompact()).toBe(AUTO_COMPACT_DEFAULTS.worker);
      fx.state.patchMeta({ autoCompactWindow: null });
      expect(settings.workerAutoCompact()).toBeNull();
      fx.state.patchMeta({ autoCompactWindow: K400 });
      expect(settings.workerAutoCompact()).toBe(K400);
    });
  });

  describe('syncShared', () => {
    it('gives the zone, the chat language and the voice settings to the services', () => {
      fx.state.patchMeta({ timeZone: KYIV, language: UKRAINIAN, voiceName: VOICE_NAME });

      settings.syncShared();

      expect(fx.zone.get()).toBe(KYIV);
      expect(i18n.current).toBe(UKRAINIAN);
      expect(fx.voice.get()).toEqual({ voiceName: VOICE_NAME });
      // The first read is the language the session starts in: no note
      expect(fx.state.languageNote).toBeNull();
    });

    it('a language changed after the first read is a note for Claude (the newest only)', () => {
      settings.syncShared();
      fx.state.patchMeta({ language: UKRAINIAN });
      settings.syncShared();
      expect(fx.state.languageNote).toBe(languageChangedNote(UKRAINIAN));

      fx.state.patchMeta({ language: POLISH });
      settings.syncShared();
      expect(fx.state.languageNote).toBe(languageChangedNote(POLISH));
    });

    it('the same language again leaves the note as it is', () => {
      settings.syncShared();
      settings.syncShared();
      expect(fx.state.languageNote).toBeNull();
    });
  });

  describe('saveMeta and settings.json', () => {
    it('writes meta.json, schedules the pinned status and mirrors every setting once (the default language not)', async () => {
      fx.state.meta = null;

      await settings.saveMeta();
      await settings.mirrorSettings();

      expect(fx.json(WORKER_KEYS.META)).toEqual({});
      expect(fx.pinned.scheduleUpdate).toHaveBeenCalled();
      expect(fx.json(SETTINGS_KEY)).toEqual(STARTED_FILE);
    });

    it('writes only the keys this worker changed: a change the fast lane made meanwhile stays', async () => {
      fx.state.patchMeta({ language: UKRAINIAN, voiceMode: VOICE_ON });
      await settings.saveMeta();
      await settings.mirrorSettings();
      const fastLane = { model: HAIKU };
      const current = fx.json(SETTINGS_KEY) ?? {};
      fx.write(SETTINGS_KEY, {
        ...current,
        fastLane,
        shared: { ...(current.shared ?? {}), timeZone: TOKYO },
      });

      await settings.setModel(SONNET);
      await settings.mirrorSettings();

      expect(fx.json(SETTINGS_KEY)).toEqual({
        worker: { model: SONNET, effort: null, mode: 'bypass' },
        shared: { timeZone: TOKYO, language: UKRAINIAN, voiceMode: VOICE_ON },
        fastLane,
      });
    });

    it('nothing changed since the last write: no write', async () => {
      await settings.saveMeta();
      await settings.mirrorSettings();
      const writes = fx.putCount(SETTINGS_KEY);

      await settings.saveMeta();
      await settings.mirrorSettings();

      expect(fx.putCount(SETTINGS_KEY)).toBe(writes);
    });

    it('saveMetaQuietly saves through best effort', async () => {
      await settings.saveMetaQuietly();

      expect(fx.bestEffort.run).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'meta.json' }),
        expect.any(Function)
      );
      expect(fx.putCount(WORKER_KEYS.META)).toBe(1);
    });
  });

  describe('at start', () => {
    it('loadLanguage: the chat language of settings.json', async () => {
      fx.write(SETTINGS_KEY, { shared: { language: UKRAINIAN } });
      await settings.loadLanguage();
      expect(i18n.current).toBe(UKRAINIAN);
    });

    it('loadLanguage: English when there is no settings.json', async () => {
      i18n.setLanguage(POLISH);
      await settings.loadLanguage();
      expect(i18n.current).toBe(DEFAULT_LANGUAGE);
    });

    it("loadSettingsFile: settings.json over meta.json's old values, nothing to write back", async () => {
      const file = {
        worker: { model: SONNET, effort: HIGH, mode: 'plan', autoCompactWindow: K400 },
        shared: { timeZone: KYIV, language: UKRAINIAN, voiceMode: VOICE_ON },
        fastLane: { model: HAIKU },
      };
      fx.write(SETTINGS_KEY, file);
      fx.state.patchMeta({ model: HAIKU, effort: LOW, autoCompactWindow: K600 });

      await settings.loadSettingsFile();

      expect(fx.state.meta).toEqual({
        model: SONNET,
        mode: 'plan',
        timeZone: KYIV,
        effort: HIGH,
        autoCompactWindow: K400,
        voiceMode: VOICE_ON,
        language: UKRAINIAN,
      });
      expect(fx.zone.get()).toBe(KYIV);
      expect(i18n.current).toBe(UKRAINIAN);
      expect(fx.voice.get()).toEqual({ voiceMode: VOICE_ON });
      expect(fx.putCount(SETTINGS_KEY)).toBe(0);
    });

    it('loadSettingsFile: an auto-compact window or effort not set in settings.json is dropped from meta.json', async () => {
      fx.write(SETTINGS_KEY, { worker: { effort: null } });
      fx.state.patchMeta({ effort: LOW, autoCompactWindow: K600 });

      await settings.loadSettingsFile();

      expect(fx.state.meta).not.toHaveProperty('effort');
      expect(fx.state.meta).not.toHaveProperty('autoCompactWindow');
      expect(settings.workerAutoCompact()).toBe(AUTO_COMPACT_DEFAULTS.worker);
    });

    it('loadSettingsFile: no settings.json yet: the resolved settings are written once', async () => {
      await settings.loadSettingsFile();

      expect(fx.json(SETTINGS_KEY)).toEqual(STARTED_FILE);
    });
  });

  describe('setMode', () => {
    it('applies the mode to the session, saves it and says so', async () => {
      expect(await settings.setMode('plan')).toBe(true);

      expect(fx.session.setPermissionMode).toHaveBeenCalledWith(SDK_MODES.plan);
      expect(fx.state.meta?.mode).toBe('plan');
      expect(fx.json(WORKER_KEYS.META)).toMatchObject({ mode: 'plan' });
      expect(fx.chat.say).toHaveBeenCalledWith(
        i18n.t('settings.modeSet', { emoji: MODES.plan.emoji, mode: 'plan' })
      );
    });

    it('quiet: saved, nothing said', async () => {
      await settings.setMode('auto', { quiet: true });

      expect(fx.state.meta?.mode).toBe('auto');
      expect(fx.chat.say).not.toHaveBeenCalled();
    });

    it('with no session: only recorded', async () => {
      fx.state.session = null;

      expect(await settings.setMode('manual')).toBe(true);

      expect(fx.session.setPermissionMode).not.toHaveBeenCalled();
      expect(fx.state.meta?.mode).toBe('manual');
    });

    it('refused by the session: the previous mode stays, the owner is told, nothing saved', async () => {
      fx.session.setPermissionMode.mockRejectedValue(REFUSED);

      expect(await settings.setMode('auto')).toBe(false);

      expect(settings.currentMode()).toBe('bypass');
      expect(fx.chat.say).toHaveBeenCalledWith(
        i18n.t('settings.modeRefused', { mode: 'auto', reason: ownerReason(i18n, REFUSED) })
      );
      expect(fx.putCount(WORKER_KEYS.META)).toBe(0);
    });
  });

  describe('syncSdkMode (the session changed its own mode)', () => {
    it('plan: recorded, not applied again, and said as Claude switching itself', async () => {
      await settings.syncSdkMode('plan');

      expect(fx.session.setPermissionMode).not.toHaveBeenCalled();
      expect(settings.currentMode()).toBe('plan');
      expect(fx.chat.say).toHaveBeenCalledWith(
        i18n.t('settings.modeSwitchedByClaude', {
          emoji: MODES.plan.emoji,
          mode: 'plan',
          previous: 'bypass',
        })
      );
    });

    it('default after plan: back to manual when manual was the mode before plan', async () => {
      await settings.setMode('manual', { quiet: true });
      await settings.setMode('plan', { quiet: true });

      await settings.syncSdkMode(SDK_MODES.manual);

      expect(settings.currentMode()).toBe('manual');
    });

    it('default after plan entered from auto: bypass', async () => {
      await settings.setMode('auto', { quiet: true });
      await settings.setMode('plan', { quiet: true });

      await settings.syncSdkMode(SDK_MODES.bypass);

      expect(settings.currentMode()).toBe('bypass');
    });

    it('the mode it is in already: nothing', async () => {
      await settings.syncSdkMode(SDK_MODES.bypass);

      expect(fx.chat.say).not.toHaveBeenCalled();
      expect(fx.putCount(WORKER_KEYS.META)).toBe(0);
    });

    it('a plan-mode tool call in flight: nothing (the worker sets the mode after its result)', async () => {
      fx.state.modeAfterTool.set(TOOL_USE_ID, 'plan');

      await settings.syncSdkMode('plan');

      expect(settings.currentMode()).toBe('bypass');
      expect(fx.chat.say).not.toHaveBeenCalled();
    });

    it('a mode /mode does not have: said, nothing recorded', async () => {
      await settings.syncSdkMode(SDK_ONLY_MODE);

      expect(settings.currentMode()).toBe('bypass');
      expect(fx.chat.say).toHaveBeenCalledWith(
        i18n.t('settings.modeUnknown', { mode: SDK_ONLY_MODE })
      );
    });
  });

  describe('setModel and setEffort', () => {
    it('setModel: the session switches, meta.json keeps it', async () => {
      expect(await settings.setModel(SONNET)).toBe(true);

      expect(fx.session.setModel).toHaveBeenCalledWith(SONNET);
      expect(fx.json(WORKER_KEYS.META)).toMatchObject({ model: SONNET });
    });

    it('setModel refused: the owner is told, the model stays', async () => {
      fx.session.setModel.mockRejectedValue(REFUSED);

      expect(await settings.setModel(SONNET)).toBe(false);

      expect(settings.modelName()).toBe(WORKER_DEFAULT_MODEL);
      expect(fx.chat.say).toHaveBeenCalledWith(
        i18n.t('settings.modelRefused', { model: SONNET, reason: ownerReason(i18n, REFUSED) })
      );
    });

    it('setEffort: a level is applied and kept; default goes back to the model own', async () => {
      expect(await settings.setEffort(HIGH)).toBe(true);
      expect(fx.session.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: HIGH });
      expect(fx.state.meta?.effort).toBe(HIGH);

      expect(await settings.setEffort('default')).toBe(true);
      expect(fx.session.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: null });
      expect(fx.state.meta).not.toHaveProperty('effort');
      expect(fx.json(WORKER_KEYS.META)).not.toHaveProperty('effort');
    });

    it('setEffort refused: the owner is told, the effort stays', async () => {
      fx.state.patchMeta({ effort: LOW });
      fx.session.applyFlagSettings.mockRejectedValue(REFUSED);

      expect(await settings.setEffort(HIGH)).toBe(false);

      expect(fx.state.meta?.effort).toBe(LOW);
      expect(fx.chat.say).toHaveBeenCalledWith(
        i18n.t('settings.effortRefused', { level: HIGH, reason: ownerReason(i18n, REFUSED) })
      );
    });
  });

  describe('setAutoCompact and setLanguage', () => {
    it('setAutoCompact: kept in meta.json and sent to the live session', async () => {
      expect(await settings.setAutoCompact(K400)).toBe(true);

      expect(fx.session.applyFlagSettings).toHaveBeenCalledWith({ autoCompactWindow: K400 });
      expect(fx.json(WORKER_KEYS.META)).toMatchObject({ autoCompactWindow: K400 });
    });

    it('setAutoCompact without save: meta.json is not written', async () => {
      await settings.setAutoCompact(null, { save: false });

      expect(fx.session.applyFlagSettings).toHaveBeenCalledWith({ autoCompactWindow: null });
      expect(fx.state.meta?.autoCompactWindow).toBeNull();
      expect(fx.putCount(WORKER_KEYS.META)).toBe(0);
    });

    it('setLanguage: the chat switches, Claude gets a note, both files keep it', async () => {
      settings.syncShared();

      await settings.setLanguage(UKRAINIAN);
      await settings.mirrorSettings();

      expect(i18n.current).toBe(UKRAINIAN);
      expect(fx.state.languageNote).toBe(languageChangedNote(UKRAINIAN));
      expect(fx.json(WORKER_KEYS.META)).toMatchObject({ language: UKRAINIAN });
      expect(fx.json(SETTINGS_KEY)).toMatchObject({ shared: { language: UKRAINIAN } });
    });
  });

  describe('syncBeforeTurn', () => {
    it('a language set in settings.json (its control message lost): taken, Claude told, not written back', async () => {
      await settings.loadSettingsFile();
      const writes = fx.putCount(SETTINGS_KEY);
      fx.write(SETTINGS_KEY, { ...STARTED_FILE, shared: { language: UKRAINIAN } });

      await settings.syncBeforeTurn();
      await settings.mirrorSettings();

      expect(fx.state.meta?.language).toBe(UKRAINIAN);
      expect(i18n.current).toBe(UKRAINIAN);
      expect(fx.state.languageNote).toBe(languageChangedNote(UKRAINIAN));
      expect(fx.putCount(SETTINGS_KEY)).toBe(writes);
    });

    it("the fast lane's /autocompact: applied and saved in meta.json, not written back", async () => {
      await settings.loadSettingsFile();
      const writes = fx.putCount(SETTINGS_KEY);
      fx.write(SETTINGS_KEY, {
        ...STARTED_FILE,
        worker: { ...STARTED_FILE.worker, autoCompactWindow: K400 },
      });

      await settings.syncBeforeTurn();
      await settings.mirrorSettings();

      expect(settings.workerAutoCompact()).toBe(K400);
      expect(fx.session.applyFlagSettings).toHaveBeenCalledWith({ autoCompactWindow: K400 });
      expect(fx.json(WORKER_KEYS.META)).toMatchObject({ autoCompactWindow: K400 });
      expect(fx.putCount(SETTINGS_KEY)).toBe(writes);
    });

    it('before any read of the file: the changes are taken all the same', async () => {
      fx.write(SETTINGS_KEY, { worker: { autoCompactWindow: null }, shared: { language: POLISH } });

      await settings.syncBeforeTurn();

      expect(fx.state.meta?.language).toBe(POLISH);
      expect(settings.workerAutoCompact()).toBeNull();
    });

    it('nothing new in settings.json: nothing changes', async () => {
      const meta = { language: DEFAULT_LANGUAGE };
      fx.state.patchMeta(meta);
      fx.write(SETTINGS_KEY, {
        worker: { autoCompactWindow: AUTO_COMPACT_DEFAULTS.worker },
        shared: { language: DEFAULT_LANGUAGE },
      });

      await settings.syncBeforeTurn();

      expect(fx.session.applyFlagSettings).not.toHaveBeenCalled();
      expect(fx.state.meta).toEqual(meta);
      expect(fx.state.languageNote).toBeNull();
    });
  });

  describe('context usage and the window in force', () => {
    it("the worker: from the live session's context usage", async () => {
      fx.session.getContextUsage.mockResolvedValue(USAGE as never);

      expect(await settings.contextUsage()).toEqual(USAGE);
      expect(await settings.windowInForce('w')).toEqual({
        window: K400,
        source: 'settings',
        threshold: THRESHOLD,
      });
    });

    it('the worker with no session: none', async () => {
      fx.state.session = null;

      expect(await settings.contextUsage()).toBeNull();
      expect(await settings.windowInForce('w')).toBeNull();
    });

    it('the fast lane: its last figures in status.json', async () => {
      fx.write(STATUS_KEY, {
        fastLane: { ctxWindow: K600, ctxWindowSource: 'default', ctxThreshold: THRESHOLD },
      });
      expect(await settings.windowInForce('f')).toEqual({
        window: K600,
        source: 'default',
        threshold: THRESHOLD,
      });

      fx.write(STATUS_KEY, { fastLane: { ctxWindow: K600 } });
      expect(await settings.windowInForce('f')).toEqual({
        window: K600,
        source: null,
        threshold: null,
      });
    });

    it('the fast lane with no figures: none', async () => {
      expect(await settings.windowInForce('f')).toBeNull();
      fx.write(STATUS_KEY, { fastLane: {} });
      expect(await settings.windowInForce('f')).toBeNull();
    });
  });
});
