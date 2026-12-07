import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Config } from '../../../../core/Config';
import { MODES, VOICE_MODELS } from '../../../../constants/chat';
import { Translator } from '../../../../i18n/Translator';
import { GeminiSpeechBudget } from '../../../../services/voice/GeminiSpeechBudget';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { ScheduledTaskStore } from '../../../../services/schedule/ScheduledTaskStore';
import { VoiceService } from '../../../../services/VoiceService';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { ScheduledRecord } from '../../../../types/scheduled';
import { SETTINGS_KEY } from '../../../../utils/Settings';
import {
  IMAGE_VERSION_ENV,
  STATUS_KEY,
  renderStatus,
  type StatusRecord,
} from '../../../../utils/state/StatusView';
import { RateLimits } from '../../turns/RateLimits';
import { WorkerSettings } from '../../settings/WorkerSettings';
import { WorkerState } from '../../session/WorkerState';
import { WorkerStatus } from '../WorkerStatus';
import {
  bindMemoryStateStore,
  TEST_BUCKET,
  type MemoryStateBucket,
} from '../../__tests__/__mocks__/WorkerSettings.mock';

const NOW = new Date('2026-12-07T10:00:00.000Z');
const LATER_MS = 60_000;
const MODEL = 'opus';
const STORED_MODEL = 'sonnet';
const EFFORT = 'high';
const MODE = 'plan';
const CONTEXT = { percentage: 42, rawMaxTokens: 1_000_000, autocompactSource: 'settings' };
const AUTO_COMPACT = 1_000_000;
const SET_WINDOW = 400_000;
const VOICE = { mode: 'auto', model: 'flash', name: 'Kore' } as const;
const FIVE_HOUR = { utilization: 0.25, resetsAt: NOW.getTime() / 1000 + 3600 };
/** This month's speech spend: $1.50 of a $10 budget. */
const SPEECH = { period: '2026-12-01T00:00:00Z', usd: 1.5, budget: 10 };
const SPEECH_TEXT = '$1.50/10';
/** A figure of a month long gone: no figure for the current period. */
const OLD_SPEECH = { ...SPEECH, period: '2025-01-01T00:00:00Z' };
const RECORD_MESSAGE_ID = 77;
const META_MESSAGE_ID = 55;
const OWN_MESSAGE_ID = 66;
const CANDIDATE = 'v1.0.0-rc.1';
const VERSION = '1.0.0';
const PURPOSE = '[Fast lane note]\nFix the login page';
const TASK = 'Fix the login page';
const ONE_OFF: ScheduledRecord = {
  id: '20261207T100000-1',
  text: 'ping',
  dueAt: NOW.toISOString(),
};
const SERIES: ScheduledRecord = {
  id: '20261207T100000-2',
  text: 'daily',
  state: 'active',
  repeat: { freq: 'daily', interval: 1, time: '09:00', start: '2026-12-07' },
};

describe('WorkerStatus', () => {
  let bucket: MemoryStateBucket;
  let env: Record<string, string>;
  let state: WorkerState;
  let settings: MockProxy<WorkerSettings>;
  let limits: MockProxy<RateLimits>;
  let voice: MockProxy<VoiceService>;
  let speechBudget: MockProxy<GeminiSpeechBudget>;
  let scheduled: MockProxy<ScheduledTaskStore>;
  let zone: OwnerTimeZone;
  let i18n: Translator;
  let status: WorkerStatus;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    bucket = bindMemoryStateStore(container);
    env = { STATE_BUCKET: TEST_BUCKET };
    container.bind(Config).toInstance(new Config(env));
    state = new WorkerState();
    state.workerState = 'running';
    settings = mock<WorkerSettings>({ workerModel: MODEL });
    limits = mock<RateLimits>();
    voice = mock<VoiceService>();
    speechBudget = mock<GeminiSpeechBudget>();
    scheduled = mock<ScheduledTaskStore>();
    i18n = container.get(Translator);
    zone = new OwnerTimeZone(i18n);
    container.bind(WorkerState).toInstance(state);
    container.bind(WorkerSettings).toInstance(settings);
    container.bind(RateLimits).toInstance(limits);
    container.bind(VoiceService).toInstance(voice);
    container.bind(GeminiSpeechBudget).toInstance(speechBudget);
    container.bind(ScheduledTaskStore).toInstance(scheduled);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(WorkerStatus).toSelf();
    status = container.get(WorkerStatus);
  });

  afterEach(useRealTimers);

  /** The live worker's figures as WorkerSettings gives them. */
  const liveSettings = () => {
    settings.currentMode.mockReturnValue(MODE);
    settings.modelName.mockReturnValue(MODEL);
    settings.workerAutoCompact.mockReturnValue(AUTO_COMPACT);
    settings.contextUsage.mockResolvedValue(CONTEXT);
    voice.voiceMode.mockReturnValue(VOICE.mode);
    voice.voiceModel.mockReturnValue(VOICE.model);
    voice.voiceName.mockReturnValue(VOICE.name);
  };
  const record = (): StatusRecord => bucket.json(STATUS_KEY) ?? {};

  it('a running worker: its figures and the shared ones go to the record, the message is rendered from it', async () => {
    liveSettings();
    state.meta = { effort: EFFORT };
    limits.planWindows.mockResolvedValue({ five_hour: FIVE_HOUR });
    speechBudget.speechUsage.mockResolvedValue(SPEECH);
    scheduled.readAll.mockResolvedValue([ONE_OFF, SERIES]);
    bucket.write(SETTINGS_KEY, { worker: { autoCompactWindow: SET_WINDOW } });

    const body = await status.body({ sleeping: false });

    const written = record();
    expect(written.worker).toMatchObject({
      state: 'running',
      task: null,
      mode: MODE,
      model: MODEL,
      effort: EFFORT,
      ctx: CONTEXT.percentage,
      autoCompactWindow: AUTO_COMPACT,
      ctxWindow: CONTEXT.rawMaxTokens,
      ctxWindowSource: CONTEXT.autocompactSource,
      ctxThreshold: null,
    });
    expect(written.shared).toEqual({
      windows: { five_hour: FIVE_HOUR },
      speech: SPEECH_TEXT,
      voice: VOICE,
      timeZone: zone.get(),
      scheduled: 1,
      series: 1,
    });
    // The auto-compact windows set come from settings.json, not from the lane's figures
    expect(body).toBe(
      renderStatus(i18n, written, {
        timeZone: zone.get(),
        modes: MODES,
        voiceModels: VOICE_MODELS,
        autoCompactSet: { worker: SET_WINDOW, fastLane: null },
      })
    );
    expect(body).toContain(`🔊${SPEECH_TEXT}`);
    expect(body).toContain(i18n.t('status.running'));
  });

  it("keeps the fast lane's section and the shared figures it does not know", async () => {
    liveSettings();
    limits.planWindows.mockResolvedValue({});
    speechBudget.speechUsage.mockResolvedValue(null);
    scheduled.readAll.mockResolvedValue([]);
    const fastLane = { model: STORED_MODEL, state: 'running' };
    bucket.write(STATUS_KEY, {
      fastLane,
      shared: { windows: { five_hour: FIVE_HOUR }, speech: SPEECH_TEXT },
    });

    await status.body({ sleeping: false });

    const written = record();
    expect(written.fastLane).toEqual(fastLane);
    expect(written.shared?.windows).toEqual({ five_hour: FIVE_HOUR });
    expect(written.shared?.speech).toBe(SPEECH_TEXT);
  });

  it('a busy worker shows what its turn is for (without the notes in front)', async () => {
    liveSettings();
    state.turn = { progress: null, started: NOW.getTime(), steps: 0, lastEdit: 0 };
    state.turnPurpose = PURPOSE;

    const body = await status.body({ sleeping: false });

    expect(record().worker).toMatchObject({ state: 'busy', task: TASK });
    expect(body).toContain(i18n.t('status.busyTask', { task: TASK }));
  });

  it('a speech figure of no current period is not shown', async () => {
    liveSettings();
    speechBudget.speechUsage.mockResolvedValue(OLD_SPEECH);

    const body = await status.body({ sleeping: false });

    expect(record().shared).not.toHaveProperty('speech');
    expect(body).not.toContain('🔊$');
  });

  it('asleep: stopped since it went to sleep (kept across updates), no context read', async () => {
    liveSettings();

    await status.body({ sleeping: true });
    await vi.advanceTimersByTimeAsync(LATER_MS);
    const body = await status.body({ sleeping: true });

    expect(record().worker).toMatchObject({
      state: 'stopped',
      since: NOW.toISOString(),
      task: null,
      ctx: null,
    });
    expect(settings.contextUsage).not.toHaveBeenCalled();
    expect(body).toContain(i18n.t('status.stopped', { time: '' }).replace(/\s*$/, ''));
  });

  it("still starting: the stored settings, not this process's defaults", async () => {
    state.workerState = 'starting';
    bucket.write(SETTINGS_KEY, { worker: { model: STORED_MODEL, mode: MODE } });

    await status.body({ sleeping: false });

    expect(record().worker).toMatchObject({
      state: 'starting',
      since: state.startingSince,
      model: STORED_MODEL,
      mode: MODE,
      ctx: null,
    });
    expect(settings.currentMode).not.toHaveBeenCalled();
  });

  it('a candidate worker carries its tag and the version of its image', async () => {
    liveSettings();
    env.CANDIDATE_TAG = CANDIDATE;
    env[IMAGE_VERSION_ENV] = VERSION;

    const body = await status.body({ sleeping: false });

    expect(record().worker).toMatchObject({ candidate: CANDIDATE, version: VERSION });
    expect(body).toContain(`🧪 ${CANDIDATE}`);
  });

  it('a worker of a project on the template (no candidate environment) never shows candidate mode', async () => {
    liveSettings();
    env[IMAGE_VERSION_ENV] = VERSION;

    const body = await status.body({ sleeping: false });

    expect(record().worker).not.toHaveProperty('candidate');
    expect(record().worker).toMatchObject({ version: VERSION });
    expect(body).not.toContain('🧪');
  });

  describe('the pinned message id', () => {
    it("the record's (the lane that pinned last) wins over this worker's", async () => {
      liveSettings();
      status.setMessageId(OWN_MESSAGE_ID);
      bucket.write(STATUS_KEY, { statusMessageId: RECORD_MESSAGE_ID });

      await status.body({ sleeping: false });

      expect(status.messageId()).toBe(RECORD_MESSAGE_ID);
    });

    it("meta.json's until the record or this worker has one", async () => {
      liveSettings();
      state.meta = { statusMessageId: META_MESSAGE_ID };

      await status.body({ sleeping: false });

      expect(status.messageId()).toBe(META_MESSAGE_ID);
    });

    it('persist writes it to the record, keeping the rest', async () => {
      bucket.write(STATUS_KEY, { fastLane: { model: STORED_MODEL } });
      status.setMessageId(OWN_MESSAGE_ID);

      await status.persist();

      expect(record()).toEqual({
        fastLane: { model: STORED_MODEL },
        statusMessageId: OWN_MESSAGE_ID,
      });
    });

    it('setMessageId(null) forgets it', () => {
      status.setMessageId(OWN_MESSAGE_ID);
      status.setMessageId(null);

      expect(status.messageId()).toBeNull();
    });
  });

  it('the record cannot be written or read: rendered from these figures alone', async () => {
    liveSettings();
    bucket.bestEffort.run.mockResolvedValue(undefined);

    const body = await status.body({ sleeping: false });

    expect(bucket.json(STATUS_KEY)).toBeUndefined();
    expect(body).toContain(i18n.t('status.running'));
    expect(body).toContain(VOICE.name);
  });
});
