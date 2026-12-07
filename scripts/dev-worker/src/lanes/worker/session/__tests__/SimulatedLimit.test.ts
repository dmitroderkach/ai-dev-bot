import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { LIMIT_SIMULATION } from '../../../../constants/limits';
import { Translator } from '../../../../i18n/Translator';
import { AnthropicTokenProxy } from '../../../../services/AnthropicTokenProxy';
import { Chat } from '../../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { LimitContinuationStore } from '../../../../services/limits/LimitContinuationStore';
import { SimulatedLimitState } from '../../../../services/limits/SimulatedLimitState';
import { createTestContainer } from '../../../../test-utils';
import { InterruptedTask } from '../../turns/InterruptedTask';
import { RateLimits } from '../../turns/RateLimits';
import { SimulatedLimit } from '../SimulatedLimit';

const NOW_MS = Date.UTC(2026, 11, 7, 12, 0, 0);
const NOW_S = NOW_MS / 1000;
const DEFAULT_SECONDS = LIMIT_SIMULATION.DEFAULT_MINUTES * 60;
const TEN_MINUTES_S = 10 * 60;
const ZONE = 'Europe/Warsaw';

describe('SimulatedLimit', () => {
  let proxy: MockProxy<AnthropicTokenProxy>;
  let state: MockProxy<SimulatedLimitState>;
  let chat: MockProxy<Chat>;
  let limits: MockProxy<RateLimits>;
  let interrupted: MockProxy<InterruptedTask>;
  let continuation: MockProxy<LimitContinuationStore>;
  let i18n: Translator;
  let simulated: SimulatedLimit;

  beforeEach(() => {
    const container = createTestContainer();
    proxy = mock<AnthropicTokenProxy>({ started: true });
    state = mock<SimulatedLimitState>({ enabled: true });
    chat = mock<Chat>();
    limits = mock<RateLimits>();
    interrupted = mock<InterruptedTask>();
    continuation = mock<LimitContinuationStore>();
    container.bind(AnthropicTokenProxy).toInstance(proxy);
    container.bind(SimulatedLimitState).toInstance(state);
    container.bind(Chat).toInstance(chat);
    container.bind(RateLimits).toInstance(limits);
    container.bind(InterruptedTask).toInstance(interrupted);
    container.bind(LimitContinuationStore).toInstance(continuation);
    container.bind(ClaudeLimitText).toSelf();
    container.bind(OwnerTimeZone).toSelf();
    container.bind(SimulatedLimit).toSelf();
    container.get<OwnerTimeZone>(OwnerTimeZone).set(ZONE);
    simulated = container.get(SimulatedLimit);
    i18n = container.get(Translator);
  });

  it('enabled: as the state says (the template’s own stack)', () => {
    expect(simulated.enabled).toBe(true);
  });

  it('/simlimit 5h: the 5-hour window for the default minutes, saved in both copies, one line', async () => {
    await simulated.command('5h', NOW_MS);

    expect(state.save).toHaveBeenCalledExactlyOnceWith({
      claim: 'five_hour',
      resetsAt: NOW_S + DEFAULT_SECONDS,
    });
    expect(chat.say).toHaveBeenCalledExactlyOnceWith(
      '🧪 Simulated 5-hour limit until 13:03 (3 min) in both lanes. /simlimit off ends it.'
    );
  });

  it('/simlimit week 10 with the worker token proxy off: only the fast lane refuses, the line says so', async () => {
    Object.assign(proxy, { started: false });

    await simulated.command('week 10', NOW_MS);

    expect(state.save).toHaveBeenCalledWith({
      claim: 'seven_day',
      resetsAt: NOW_S + TEN_MINUTES_S,
    });
    expect(chat.say).toHaveBeenCalledWith(
      expect.stringContaining(
        'weekly limit until 13:10 (10 min) in both lanes (the worker token proxy is off'
      )
    );
  });

  it('off: both copies off, the limit both lanes remember ends, a waiting continuation goes now', async () => {
    await simulated.command('off', NOW_MS);

    expect(state.save).toHaveBeenCalledExactlyOnceWith(null);
    expect(limits.onRateLimit).toHaveBeenCalledWith({ status: 'allowed' });
    expect(continuation.endLimit).toHaveBeenCalledExactlyOnceWith(NOW_MS);
    expect(interrupted.load).toHaveBeenCalledOnce();
    expect(continuation.endLimit.mock.invocationCallOrder[0]).toBeLessThan(
      interrupted.load.mock.invocationCallOrder[0]
    );
    expect(chat.say).toHaveBeenCalledWith(i18n.t('commands.simlimitOff'));
  });

  it('a wrong argument: the usage line, nothing changed', async () => {
    await simulated.command('day -1', NOW_MS);

    expect(state.save).not.toHaveBeenCalled();
    expect(chat.say).toHaveBeenCalledExactlyOnceWith(
      i18n.t('commands.simlimitUsage', { minutes: LIMIT_SIMULATION.DEFAULT_MINUTES })
    );
  });

  it('in the chat language (Ukrainian): the lines of on, off and the usage', async () => {
    i18n.setLanguage('uk');
    await simulated.command('5h', NOW_MS);
    await simulated.command('off', NOW_MS);
    await simulated.command('day', NOW_MS);

    expect(chat.say.mock.calls.map(([line]) => line)).toEqual([
      expect.stringMatching(/^🧪 Імітований 5-годинний ліміт до 13:03 \(3 хв\)/),
      expect.stringMatching(
        /^🧪 Імітований ліміт вимкнено: наступне повідомлення одразу піде до Claude/
      ),
      expect.stringMatching(/^🧪 \/simlimit 5h\|week \[хвилини\] \(типово 3\)/),
    ]);
  });
});
