import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { GoogleAuth } from '../../../clients/google/GoogleAuth';
import { PubSubClient } from '../../../clients/google/PubSubClient';
import { StateStore } from '../../../clients/aws/StateStore';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { GOOGLE } from '../../../constants/google';
import { GoogleApiError } from '../../../errors/GoogleApiError';
import { Translator } from '../../../i18n/Translator';
import {
  createMockLogger,
  createMockLoggerFactory,
  createTestContainer,
} from '../../../test-utils';
import type { PubSubMessage, ServiceAccountKey } from '../../../types/google';
import type { SpeechUsage } from '../../../types/progress';
import { SPEECH_BUDGET_NAME } from '../../../utils/voice/SpeechBudget';
import { Chat } from '../../chat/Chat';
import { BUDGET_PULL_MS, GeminiSpeechBudget, SpeechBudgetError } from '../GeminiSpeechBudget';
import { OwnerTimeZone } from '../../chat/OwnerTimeZone';
import { VoiceSettings } from '../VoiceSettings';
import { createSpeechBudget, stubGoogleFetch } from '../../__tests__/__mocks__/VoiceService.mock';

const NOW = new Date('2026-12-06T12:00:00Z');
const PERIOD = '2026-12-01T00:00:00Z';
const BUDGET_USD = 10;
const WARN_USD = 8.5;
const SPENT_USD = 10.5;
const OK_USD = 2;
const HOURS_OLD = 3;
const HOUR_MS = 3_600_000;
const STALE_MS = 49 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
/** The gap of the live case (youtube-pip, 2026-12-20): 3.5 days with the worker asleep and a quiet chat. */
const SILENCE_MS = 3.5 * DAY_MS;
const LIVE_FIGURE_AGE_MS = 37 * 60 * 1000;
const LIVE_SECOND_PULL_MS = 50 * 1000;
const ACCOUNT: ServiceAccountKey = {
  client_email: 'speech@example.iam.gserviceaccount.com',
  private_key: '',
  token_uri: 'https://oauth2.example/token',
  project_id: 'speech-project',
};
const SUBSCRIPTION = `projects/speech-project/subscriptions/${GOOGLE.BUDGET_SUBSCRIPTION_DEFAULT}`;
const CUSTOM_SUBSCRIPTION_ID = 'tts-budget-second-bot';
const PUBSUB_ID_MAX = 255;
/** Not Pub/Sub subscription ids: too short, a digit first, a space, Google's reserved prefix, too long. */
const INVALID_SUBSCRIPTION_IDS = [
  'ab',
  '1tts',
  'tts budget',
  'goog-tts',
  't'.repeat(PUBSUB_ID_MAX + 1),
];
const GEMINI_MODEL = 'flash';
const PULL_FAILURE = 'pubsub down';
const FORBIDDEN = 403;
/** The service account lost its role on the subscription. */
const REFUSED = new GoogleApiError(
  'Google pull 403: User not authorized to perform this action.',
  'pull',
  1,
  undefined,
  FORBIDDEN
);

/** A budget notification as Pub/Sub delivers it. */
function notification(usd: number, ackId: string, publishTime = NOW.toISOString()): PubSubMessage {
  const data = {
    budgetDisplayName: SPEECH_BUDGET_NAME,
    costAmount: usd,
    budgetAmount: BUDGET_USD,
    costIntervalStart: PERIOD,
    currencyCode: 'USD',
  };
  return {
    ackId,
    message: {
      data: Buffer.from(JSON.stringify(data)).toString('base64'),
      attributes: { budgetId: 'b', billingAccountId: 'a' },
      publishTime,
    },
  };
}

/** Google's figure as saved in the state bucket. */
const figure = (usd: number, extra: Partial<SpeechUsage> = {}): SpeechUsage => ({
  period: PERIOD,
  usd,
  budget: BUDGET_USD,
  currency: 'USD',
  updatedAt: NOW.toISOString(),
  ...extra,
});

describe('GeminiSpeechBudget', () => {
  let budget: GeminiSpeechBudget;
  let chat: MockProxy<Chat>;
  let store: MockProxy<StateStore>;
  let pubsub: MockProxy<PubSubClient>;
  let google: MockProxy<GoogleAuth>;
  let settings: VoiceSettings;
  let i18n: Translator;
  let saved: SpeechUsage | null;
  let logger: MockProxy<Logger>;

  function build(env: Record<string, string> = {}): void {
    const container = createTestContainer();
    chat = mock<Chat>();
    store = mock<StateStore>();
    pubsub = mock<PubSubClient>();
    google = mock<GoogleAuth>();
    settings = new VoiceSettings();
    const zone = mock<OwnerTimeZone>();
    zone.time.mockReturnValue('12:00');
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    saved = null;
    store.getJson.mockImplementation(async () => saved as never);
    store.updateJson.mockImplementation(async (_key, patch) => {
      saved = (typeof patch === 'function' ? patch((saved ?? {}) as never) : patch) as SpeechUsage;
      return saved as never;
    });
    google.serviceAccount.mockReturnValue(ACCOUNT);
    pubsub.pull.mockResolvedValue([]);
    logger = createMockLogger();
    container.bind(LoggerFactory).toInstance(createMockLoggerFactory(logger));
    container.bind(Config).toInstance(new Config({ TTS_MONTHLY_BUDGET_USD: '10', ...env }));
    container.bind(Chat).toInstance(chat);
    container.bind(StateStore).toInstance(store);
    container.bind(PubSubClient).toInstance(pubsub);
    container.bind(GoogleAuth).toInstance(google);
    container.bind(VoiceSettings).toInstance(settings);
    container.bind(OwnerTimeZone).toInstance(zone);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(GeminiSpeechBudget).toSelf();
    budget = container.get(GeminiSpeechBudget);
    i18n = container.get(Translator);
  }

  /** The regular pulls over `ms`, one every BUDGET_PULL_MS, the first one now. */
  async function pullFor(ms: number): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += BUDGET_PULL_MS) {
      await budget.pullSpeechBudget();
      vi.advanceTimersByTime(BUDGET_PULL_MS);
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    build();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('pullSpeechBudgetIfDue: pulls at once in a new process, not again within the interval', async () => {
    vi.useRealTimers();
    const real = createSpeechBudget();
    const pulls: string[] = [];
    stubGoogleFetch((url) => {
      pulls.push(url);
      return new Response(JSON.stringify({ receivedMessages: [] }));
    });
    await real.pullSpeechBudgetIfDue();
    const first = pulls.length;
    expect(first).toBeGreaterThanOrEqual(1);
    expect(
      pulls.every((url) => url.includes(`/subscriptions/${GOOGLE.BUDGET_SUBSCRIPTION_DEFAULT}`))
    ).toBe(true);
    await real.pullSpeechBudgetIfDue();
    expect(pulls.length).toBe(first);
  });

  it('a pull is due again after BUDGET_PULL_MS', async () => {
    await budget.pullSpeechBudgetIfDue();
    await budget.pullSpeechBudgetIfDue();
    expect(pubsub.pull).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BUDGET_PULL_MS + 1);
    await budget.pullSpeechBudgetIfDue();
    expect(pubsub.pull).toHaveBeenCalledTimes(2);
  });

  it('no service account or Gemini speech off: nothing is pulled', async () => {
    google.serviceAccount.mockReturnValue(null);
    await budget.pullSpeechBudget();
    build({ TTS_MONTHLY_BUDGET_USD: '0' });
    await budget.pullSpeechBudget();
    expect(pubsub.pull).not.toHaveBeenCalled();
  });

  it('the backlog is pulled until empty; the newest figure is saved, then everything acknowledged', async () => {
    const changed = vi.fn();
    budget.onUsageChanged = changed;
    pubsub.pull
      .mockResolvedValueOnce([notification(OK_USD, 'a1', '2026-12-06T10:00:00Z')])
      .mockResolvedValueOnce([notification(OK_USD + 1, 'a2')])
      .mockResolvedValueOnce([]);

    await budget.pullSpeechBudget();

    expect(pubsub.pull).toHaveBeenCalledTimes(3);
    expect(saved).toMatchObject({ period: PERIOD, usd: OK_USD + 1, budget: BUDGET_USD });
    expect(changed).toHaveBeenCalled();
    expect(pubsub.acknowledge).toHaveBeenCalledWith(SUBSCRIPTION, ['a1', 'a2']);
    expect(chat.say).not.toHaveBeenCalled();
  });

  it('nothing new and a record saved already: written once an hour, the status not refreshed', async () => {
    const changed = vi.fn();
    budget.onUsageChanged = changed;
    saved = figure(OK_USD);
    await pullFor(HOUR_MS - BUDGET_PULL_MS);
    expect(store.updateJson).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BUDGET_PULL_MS);
    await budget.pullSpeechBudget();
    expect(store.updateJson).toHaveBeenCalledTimes(2);
    expect(saved?.quiet?.since).toBe(NOW.toISOString());
    expect(changed).not.toHaveBeenCalled();
    expect(pubsub.acknowledge).not.toHaveBeenCalled();
  });

  it('no figure yet: the wait is recorded from now', async () => {
    await budget.pullSpeechBudget();
    expect(saved).toEqual({
      waitingSince: NOW.toISOString(),
      quiet: {
        figure: NOW.toISOString(),
        since: NOW.toISOString(),
        lastPullAt: NOW.toISOString(),
      },
    });
  });

  it('80% spent: warned once a period', async () => {
    pubsub.pull.mockResolvedValueOnce([notification(WARN_USD, 'w1')]);
    await budget.pullSpeechBudget();
    expect(chat.say).toHaveBeenCalledTimes(1);
    expect(chat.say.mock.calls[0][0]).toBe(
      i18n.t('voice.budgetWarning', { spent: '$8.50', budget: '$10.00' })
    );
    expect(saved?.warned).toBe(PERIOD);

    pubsub.pull.mockResolvedValueOnce([notification(WARN_USD, 'w2')]);
    await budget.pullSpeechBudget();
    expect(chat.say).toHaveBeenCalledTimes(1);
  });

  describe('no figure for 48 h of regular pulls', () => {
    beforeEach(() => settings.load({ voiceModel: GEMINI_MODEL }));

    it('said once, also when one of the pulls failed', async () => {
      saved = figure(OK_USD);
      await pullFor(DAY_MS);
      pubsub.pull.mockRejectedValueOnce(new Error(PULL_FAILURE));
      await pullFor(DAY_MS);
      expect(chat.say).not.toHaveBeenCalled();

      await pullFor(HOUR_MS);
      expect(chat.say).toHaveBeenCalledTimes(1);
      expect(chat.say.mock.calls[0][0]).toMatch(/48 h/);
      expect(saved?.staleNoted).toBe(saved?.updatedAt);

      await pullFor(DAY_MS);
      expect(chat.say).toHaveBeenCalledTimes(1);
    });

    it('said once when there has never been a figure', async () => {
      await pullFor(STALE_MS + DAY_MS);
      expect(chat.say).toHaveBeenCalledTimes(1);
    });

    it('said with a pull only every few hours (nights without the bot)', async () => {
      saved = figure(OK_USD);
      const nightMs = 10 * HOUR_MS;
      for (let elapsed = 0; elapsed <= STALE_MS; elapsed += nightMs) {
        await budget.pullSpeechBudget();
        vi.advanceTimersByTime(nightMs);
      }
      await budget.pullSpeechBudget();
      expect(chat.say).toHaveBeenCalledTimes(1);
    });

    it('nobody pulled for days and the first pull is empty: nothing said, the next one brings the figure', async () => {
      saved = figure(OK_USD);
      await pullFor(HOUR_MS);
      vi.advanceTimersByTime(SILENCE_MS);
      await budget.pullSpeechBudget();
      expect(chat.say).not.toHaveBeenCalled();

      vi.advanceTimersByTime(LIVE_SECOND_PULL_MS);
      const published = new Date(Date.now() - LIVE_FIGURE_AGE_MS).toISOString();
      pubsub.pull.mockResolvedValueOnce([notification(OK_USD, 'late', published)]);
      await budget.pullSpeechBudget();
      expect(chat.say).not.toHaveBeenCalled();
      expect(saved?.updatedAt).toBe(published);
      expect(saved?.quiet?.figure).toBe(published);
    });

    it('a record of an earlier version (no `quiet`) starts the count now', async () => {
      saved = figure(OK_USD, { updatedAt: new Date(NOW.getTime() - STALE_MS).toISOString() });
      await budget.pullSpeechBudget();
      expect(chat.say).not.toHaveBeenCalled();
      expect(saved?.quiet?.since).toBe(NOW.toISOString());
    });

    it('Chirp 3 HD speaks: nothing said', async () => {
      settings.load({ voiceModel: 'chirp3' });
      saved = figure(OK_USD);
      await pullFor(STALE_MS);
      expect(chat.say).not.toHaveBeenCalled();
    });
  });

  describe('failing pulls', () => {
    beforeEach(() => {
      settings.load({ voiceModel: GEMINI_MODEL });
      saved = figure(OK_USD);
    });

    it('a refused one is logged, not thrown, and said once when the next is refused too', async () => {
      pubsub.pull.mockRejectedValue(REFUSED);
      await expect(budget.pullSpeechBudget()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith('budget pull failed', { error: REFUSED });
      expect(chat.say).not.toHaveBeenCalled();
      // The figure stays: the limit goes on by it
      expect(saved).toMatchObject({ usd: OK_USD, period: PERIOD });

      vi.advanceTimersByTime(BUDGET_PULL_MS);
      await pullFor(DAY_MS);
      expect(chat.say).toHaveBeenCalledTimes(1);
      const [line] = chat.say.mock.calls[0];
      expect(line).toContain(GOOGLE.BUDGET_SUBSCRIPTION_DEFAULT);
      expect(line).toContain(i18n.t('chat.reasonAccessDenied'));
      expect(line).not.toContain(REFUSED.message);
    });

    it('said again for a new failure after a pull that worked', async () => {
      pubsub.pull.mockRejectedValue(REFUSED);
      await pullFor(HOUR_MS);
      pubsub.pull.mockResolvedValue([]);
      await budget.pullSpeechBudget();
      expect(saved?.pullError).toBeUndefined();

      pubsub.pull.mockRejectedValue(REFUSED);
      await pullFor(HOUR_MS);
      expect(chat.say).toHaveBeenCalledTimes(2);
    });

    it('a network error is said only after 48 h of failing pulls', async () => {
      pubsub.pull.mockRejectedValue(new Error(PULL_FAILURE));
      await pullFor(2 * DAY_MS);
      expect(chat.say).not.toHaveBeenCalled();
      await pullFor(HOUR_MS);
      expect(chat.say).toHaveBeenCalledTimes(1);
    });

    it('the other lane said it already: not said twice', async () => {
      const since = new Date(NOW.getTime() - HOUR_MS).toISOString();
      saved = figure(OK_USD, { pullError: { since, noted: true } });
      pubsub.pull.mockRejectedValue(REFUSED);
      await pullFor(HOUR_MS);
      expect(chat.say).not.toHaveBeenCalled();
    });

    it('not said while Chirp 3 HD speaks, nor when the record cannot be written', async () => {
      pubsub.pull.mockRejectedValue(REFUSED);
      settings.load({ voiceModel: 'chirp3' });
      await pullFor(HOUR_MS);
      settings.load({ voiceModel: GEMINI_MODEL });
      store.updateJson.mockResolvedValue(undefined as never);
      await pullFor(HOUR_MS);
      expect(chat.say).not.toHaveBeenCalled();
    });

    it('never a figure so far: said without one', async () => {
      saved = null;
      pubsub.pull.mockRejectedValue(REFUSED);
      await pullFor(DAY_MS);
      expect(chat.say).toHaveBeenCalledTimes(1);
      expect(chat.say.mock.calls[0][0]).not.toContain('$');
    });
  });

  describe('the subscription (TTS_BUDGET_SUBSCRIPTION)', () => {
    it.each<Record<string, string>>([{}, { TTS_BUDGET_SUBSCRIPTION: '' }])(
      'unset or empty: the default (%o)',
      async (env) => {
        build(env);
        await budget.pullSpeechBudget();
        expect(pubsub.pull).toHaveBeenCalledWith(
          SUBSCRIPTION,
          expect.any(Number),
          expect.any(Number)
        );
        expect(logger.warn).not.toHaveBeenCalled();
      }
    );

    it('a custom one: pulled, acknowledged and named in the stale-data note', async () => {
      build({ TTS_BUDGET_SUBSCRIPTION: CUSTOM_SUBSCRIPTION_ID });
      const custom = `projects/speech-project/subscriptions/${CUSTOM_SUBSCRIPTION_ID}`;
      settings.load({ voiceModel: GEMINI_MODEL });
      saved = figure(OK_USD);
      pubsub.pull.mockResolvedValueOnce([notification(OK_USD, 'a1', String(saved.updatedAt))]);

      await pullFor(STALE_MS);

      expect(pubsub.pull).toHaveBeenCalledWith(custom, expect.any(Number), expect.any(Number));
      expect(pubsub.acknowledge).toHaveBeenCalledWith(custom, ['a1']);
      expect(chat.say.mock.calls[0][0]).toContain(CUSTOM_SUBSCRIPTION_ID);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each(INVALID_SUBSCRIPTION_IDS)(
      'an invalid one (%s): warned, the default used',
      async (id) => {
        build({ TTS_BUDGET_SUBSCRIPTION: id });
        await budget.pullSpeechBudget();
        expect(pubsub.pull).toHaveBeenCalledWith(
          SUBSCRIPTION,
          expect.any(Number),
          expect.any(Number)
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('TTS_BUDGET_SUBSCRIPTION'),
          expect.objectContaining({ value: id })
        );
      }
    );
  });

  describe('speechUsage', () => {
    it('none saved: null; an old estimate: only its wait; a figure as saved', async () => {
      await expect(budget.speechUsage()).resolves.toBeNull();
      saved = { waitingSince: PERIOD, usd: OK_USD } as SpeechUsage;
      await expect(budget.speechUsage()).resolves.toEqual({ waitingSince: PERIOD });
      saved = figure(OK_USD);
      await expect(budget.speechUsage()).resolves.toEqual(figure(OK_USD));
    });
  });

  describe('speechUsageText', () => {
    it('Gemini speech off', async () => {
      build({ TTS_MONTHLY_BUDGET_USD: '0' });
      await expect(budget.speechUsageText()).resolves.toBe(i18n.t('voice.geminiOff'));
    });

    it('no figure yet', async () => {
      await expect(budget.speechUsageText()).resolves.toBe(
        i18n.t('voice.usageNone', { budgetName: SPEECH_BUDGET_NAME })
      );
    });

    it("Google's figure and its age", async () => {
      saved = figure(OK_USD, {
        updatedAt: new Date(NOW.getTime() - HOURS_OLD * HOUR_MS).toISOString(),
      });
      await expect(budget.speechUsageText()).resolves.toBe(
        i18n.t('voice.usage', { spent: '$2.00', budget: '$10.00', hours: HOURS_OLD })
      );
    });
  });

  describe('checkSpeechBudget', () => {
    it('Gemini speech off: refused', async () => {
      build({ TTS_MONTHLY_BUDGET_USD: '0' });
      await expect(budget.checkSpeechBudget()).rejects.toBeInstanceOf(SpeechBudgetError);
    });

    it('within the budget: passes', async () => {
      saved = figure(OK_USD);
      await expect(budget.checkSpeechBudget()).resolves.toBeUndefined();
    });

    it('spent: said once a period, refused every time', async () => {
      saved = figure(SPENT_USD);
      await expect(budget.checkSpeechBudget()).rejects.toThrow(
        i18n.t('voice.budgetExhaustedReason')
      );
      expect(chat.say).toHaveBeenCalledWith(
        i18n.t('voice.budgetExhausted', { spent: '$10.50', budget: '$10.00' })
      );
      expect(saved?.exhausted).toBe(PERIOD);

      await expect(budget.checkSpeechBudget()).rejects.toBeInstanceOf(SpeechBudgetError);
      expect(chat.say).toHaveBeenCalledTimes(1);
    });
  });
});
