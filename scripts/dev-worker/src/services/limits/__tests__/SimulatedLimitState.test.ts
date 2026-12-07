import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { StateStore } from '../../../clients/aws/StateStore';
import { LIMIT_SIMULATION } from '../../../constants/limits';
import { Config } from '../../../core/Config';
import { createTestContainer } from '../../../test-utils';
import type { SimulatedPlanLimit } from '../../../types/limits';
import { SIMULATED_REFUSAL } from '../../../utils/claude/SimulatedLimits';
import { AnthropicTokenProxy } from '../../AnthropicTokenProxy';
import { LimitSimulationScope } from '../LimitSimulationScope';
import { SimulatedLimitState } from '../SimulatedLimitState';

const SIM = {
  TOKEN: 'sk-ant-oat01-real-token-for-the-test',
  WINDOW_S: 3 * 60,
  MS_PER_SECOND: 1000,
  TEMPLATE_REPO: 'dmitroderkach/ai-dev-bot',
  OTHER_REPO: 'example-owner/example-project',
} as const;
const OFF = { state: 'off' };
const READ_OPTIONS = { accessDeniedIsMissing: true };

/** A model request's answer through the proxy: its status, headers and body. */
interface ProxyAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** The real time (the proxy compares the reset with Date.now()) in whole seconds. */
const nowS = () => Math.floor(Date.now() / SIM.MS_PER_SECOND);
const lasting = (claim: SimulatedPlanLimit['claim'] = 'five_hour'): SimulatedPlanLimit => ({
  claim,
  resetsAt: nowS() + SIM.WINDOW_S,
});

/** A model request through the proxy as Claude Code sends it. */
async function modelRequest(proxy: AnthropicTokenProxy): Promise<ProxyAnswer> {
  const url = new URL(`${proxy.url}/v1/messages?beta=true`);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.placeholder}` },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end('{"model":"x"}');
  });
}

describe('SimulatedLimitState', () => {
  let proxy: AnthropicTokenProxy;
  let store: MockProxy<StateStore>;
  let state: SimulatedLimitState;

  /** The state of a stack serving `repo` (GITHUB_REPO). */
  function stateFor(repo: string): SimulatedLimitState {
    const container = createTestContainer();
    container.bind(Config).toInstance(new Config({ GITHUB_REPO: repo }));
    container.bind(AnthropicTokenProxy).toInstance(proxy);
    container.bind(StateStore).toInstance(store);
    container.bind(LimitSimulationScope).toSelf();
    container.bind(SimulatedLimitState).toSelf();
    return container.get(SimulatedLimitState);
  }

  beforeEach(() => {
    proxy = new AnthropicTokenProxy();
    store = mock<StateStore>();
    state = stateFor(SIM.TEMPLATE_REPO);
  });

  afterEach(async () => {
    if (proxy.started) await proxy.close();
  });

  describe("the template's own stack", () => {
    it("the fast lane's copy lasts: its proxy refuses a model request like the plan limit", async () => {
      const limit = lasting();
      store.getJson.mockResolvedValueOnce({ state: 'on', ...limit });
      await proxy.start(SIM.TOKEN);

      await state.refresh(LIMIT_SIMULATION.FAST_LANE_KEY);

      expect(state.enabled).toBe(true);
      expect(store.getJson).toHaveBeenCalledWith(LIMIT_SIMULATION.FAST_LANE_KEY, READ_OPTIONS);
      expect(proxy.simulatedLimit).toEqual(limit);
      const refused = await modelRequest(proxy);
      expect(refused.status).toBe(SIMULATED_REFUSAL.STATUS);
      expect(JSON.parse(refused.body)).toEqual(SIMULATED_REFUSAL.BODY);
      expect(refused.headers).toMatchObject({
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-reset': String(limit.resetsAt),
        'anthropic-ratelimit-unified-representative-claim': 'five_hour',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
      });
    });

    it('read once per cache window; after it, the off state lets requests go', async () => {
      const start = Date.now();
      const limit = lasting('seven_day');
      store.getJson.mockResolvedValueOnce({ state: 'on', ...limit }).mockResolvedValueOnce(OFF);

      await state.refresh(LIMIT_SIMULATION.FAST_LANE_KEY, start);
      await state.refresh(LIMIT_SIMULATION.FAST_LANE_KEY, start + LIMIT_SIMULATION.CACHE_MS - 1);
      expect(store.getJson).toHaveBeenCalledOnce();
      expect(proxy.simulatedLimit).toEqual(limit);

      await state.refresh(LIMIT_SIMULATION.FAST_LANE_KEY, start + LIMIT_SIMULATION.CACHE_MS);
      expect(store.getJson).toHaveBeenCalledTimes(2);
      expect(proxy.simulatedLimit).toBeNull();
    });

    it('load (each invocation) reads whatever the cache holds', async () => {
      const start = Date.now();
      const limit = lasting();
      store.getJson.mockResolvedValueOnce(null).mockResolvedValueOnce({ state: 'on', ...limit });

      await state.refresh(LIMIT_SIMULATION.FAST_LANE_KEY, start);
      await state.load(LIMIT_SIMULATION.FAST_LANE_KEY, start + 1);

      expect(store.getJson).toHaveBeenCalledTimes(2);
      expect(proxy.simulatedLimit).toEqual(limit);
    });

    it('a past window, an unknown window or the off state: nothing refused', async () => {
      const now = Date.now();
      for (const saved of [
        { state: 'on', claim: 'five_hour', resetsAt: nowS() - 1 },
        { state: 'on', claim: 'one_day', resetsAt: nowS() + SIM.WINDOW_S },
        OFF,
      ]) {
        store.getJson.mockResolvedValueOnce(saved);
        await state.load(LIMIT_SIMULATION.FAST_LANE_KEY, now);
        expect(proxy.simulatedLimit).toBeNull();
      }
    });

    it('save: the worker writes both copies; off writes the off state to both (never a delete)', async () => {
      const limit = lasting();

      await state.save(limit);
      expect(store.putJson).toHaveBeenCalledWith(LIMIT_SIMULATION.WORKER_KEY, {
        state: 'on',
        ...limit,
      });
      expect(store.putJson).toHaveBeenCalledWith(LIMIT_SIMULATION.FAST_LANE_KEY, {
        state: 'on',
        ...limit,
      });
      expect(proxy.simulatedLimit).toEqual(limit);

      await state.save(null);
      expect(store.putJson).toHaveBeenCalledWith(LIMIT_SIMULATION.WORKER_KEY, OFF);
      expect(store.putJson).toHaveBeenCalledWith(LIMIT_SIMULATION.FAST_LANE_KEY, OFF);
      expect(store.delete).not.toHaveBeenCalled();
      expect(proxy.simulatedLimit).toBeNull();
    });

    it('the window ends (its copy off, or off here): the lane hears it, to forget its remembered limit', async () => {
      const ended = vi.fn();
      state.onEnded = ended;
      const now = Date.now();
      store.getJson.mockResolvedValueOnce({ state: 'on', ...lasting() }).mockResolvedValue(OFF);

      await state.load(LIMIT_SIMULATION.FAST_LANE_KEY, now);
      expect(ended).not.toHaveBeenCalled();
      await state.load(LIMIT_SIMULATION.FAST_LANE_KEY, now);
      await state.load(LIMIT_SIMULATION.FAST_LANE_KEY, now);
      expect(ended).toHaveBeenCalledOnce();

      // The owner's off: heard even with no window in this process (the lane may remember its refusals)
      await state.save(null);
      expect(ended).toHaveBeenCalledTimes(2);
    });

    it("applyOwn: the fast lane's /simlimit applied at once; off writes the off state to its copy (its role cannot delete)", async () => {
      const ended = vi.fn();
      state.onEnded = ended;
      const limit = lasting();

      await state.applyOwn(limit);
      expect(store.putJson).toHaveBeenCalledExactlyOnceWith(LIMIT_SIMULATION.FAST_LANE_KEY, {
        state: 'on',
        ...limit,
      });
      expect(proxy.simulatedLimit).toEqual(limit);
      // The worker's write comes later: this lane's cached read does not undo the window meanwhile
      await state.refresh(LIMIT_SIMULATION.FAST_LANE_KEY);
      expect(store.getJson).not.toHaveBeenCalled();

      await state.applyOwn(null);
      expect(store.putJson).toHaveBeenLastCalledWith(LIMIT_SIMULATION.FAST_LANE_KEY, OFF);
      expect(store.delete).not.toHaveBeenCalled();
      expect(proxy.simulatedLimit).toBeNull();
      expect(ended).toHaveBeenCalledOnce();
    });
  });

  describe('any other stack', () => {
    it('nothing read or written, the proxy never simulates', async () => {
      const other = stateFor(SIM.OTHER_REPO);
      store.getJson.mockResolvedValue({ state: 'on', ...lasting() });

      await other.load(LIMIT_SIMULATION.FAST_LANE_KEY);
      await other.refresh(LIMIT_SIMULATION.FAST_LANE_KEY);
      await other.applyOwn(lasting());
      await other.save(lasting());

      expect(other.enabled).toBe(false);
      expect(store.getJson).not.toHaveBeenCalled();
      expect(store.putJson).not.toHaveBeenCalled();
      expect(proxy.simulatedLimit).toBeNull();
    });
  });
});
