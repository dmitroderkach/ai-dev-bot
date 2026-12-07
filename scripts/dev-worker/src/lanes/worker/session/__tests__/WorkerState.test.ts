import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContainer } from '../../../../test-utils';
import { WorkerState, type AgentState } from '../WorkerState';

const SONNET = 'sonnet';
const KYIV = 'Europe/Kyiv';
const SINCE = Date.parse('2026-12-02T16:00:00Z');
const RUNNING_ID = 'agent_1';
const ENDED_ID = 'agent_2';

const agent = (description: string, ended: AgentState['ended']): AgentState => ({
  description,
  type: 'general',
  toolUseId: null,
  since: SINCE,
  ended,
});

describe('WorkerState', () => {
  let state: WorkerState;

  beforeEach(() => {
    const container = createTestContainer();
    container.bind(WorkerState).toSelf();
    state = container.get(WorkerState);
  });

  it("requestStop: the lane's stop is called; the first reason wins", () => {
    const stop = vi.fn();
    state.onStop(stop);

    state.requestStop('idle');
    state.requestStop('sigterm');

    expect(state.stopReason).toBe('idle');
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('requestStop before the lane subscribed: only the reason is kept', () => {
    state.requestStop('crash');

    expect(state.stopReason).toBe('crash');
  });

  it('patchMeta: a shallow merge into meta.json, also when there is none yet', () => {
    expect(state.patchMeta({ model: SONNET })).toEqual({ model: SONNET });
    state.patchMeta({ timeZone: KYIV });

    expect(state.meta).toEqual({ model: SONNET, timeZone: KYIV });
  });

  it('runningAgents: only the subagents not ended', () => {
    const running = agent('Review', false);
    state.agents.set(RUNNING_ID, running);
    state.agents.set(ENDED_ID, agent('Old', 'completed'));

    expect(state.runningAgents()).toEqual([[RUNNING_ID, running]]);
  });
});
