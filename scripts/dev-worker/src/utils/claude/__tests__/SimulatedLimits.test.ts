import { describe, expect, it } from 'vitest';
import { LIMIT_SIMULATION } from '../../../constants/limits';
import {
  isModelRequest,
  lastingSimulation,
  parseSimulatedLimit,
  simulatedRefusalHeaders,
  simulationRecord,
} from '../SimulatedLimits';

const MS_PER_SECOND = 1000;
const NOW = Date.parse('2026-12-07T11:34:06Z');
const NOW_S = NOW / MS_PER_SECOND;
const DEFAULT_WINDOW_S = LIMIT_SIMULATION.DEFAULT_MINUTES * 60;
const TEN_MINUTES_S = 10 * 60;

describe('SimulatedLimits', () => {
  it('parseSimulatedLimit: a window from now (default minutes), off, or the usage', () => {
    expect(parseSimulatedLimit('5h', NOW)).toEqual({
      kind: 'on',
      limit: { claim: 'five_hour', resetsAt: NOW_S + DEFAULT_WINDOW_S },
      minutes: LIMIT_SIMULATION.DEFAULT_MINUTES,
    });
    expect(parseSimulatedLimit('WEEK 10', NOW)).toEqual({
      kind: 'on',
      limit: { claim: 'seven_day', resetsAt: NOW_S + TEN_MINUTES_S },
      minutes: 10,
    });
    expect(parseSimulatedLimit(' OFF ', NOW)).toEqual({ kind: 'off' });
    for (const wrong of [undefined, '', 'day', '5h -1', '5h x', '5h 3 more', 'off now'])
      expect(parseSimulatedLimit(wrong, NOW)).toEqual({ kind: 'usage' });
  });

  it('simulationRecord and lastingSimulation: on until its reset; off, past or unknown is none', () => {
    const limit = { claim: 'five_hour', resetsAt: NOW_S + 1 } as const;
    expect(simulationRecord(limit)).toEqual({ state: 'on', ...limit });
    expect(simulationRecord(null)).toEqual({ state: 'off' });
    expect(lastingSimulation(simulationRecord(limit), NOW)).toEqual(limit);
    expect(lastingSimulation(simulationRecord(null), NOW)).toBeNull();
    expect(lastingSimulation({ state: 'on', claim: 'five_hour', resetsAt: NOW_S }, NOW)).toBeNull();
    expect(lastingSimulation(null, NOW)).toBeNull();
  });

  it('isModelRequest: POST /v1/messages only', () => {
    expect(isModelRequest('POST', '/v1/messages?beta=true')).toBe(true);
    expect(isModelRequest('POST', '/v1/messages/count_tokens')).toBe(false);
    expect(isModelRequest('GET', '/v1/messages')).toBe(false);
    expect(isModelRequest('GET', '/api/oauth/usage')).toBe(false);
  });

  it('simulatedRefusalHeaders: the window, its reset and the time left', () => {
    const headers = simulatedRefusalHeaders({ claim: 'five_hour', resetsAt: NOW_S }, NOW);
    expect(headers['anthropic-ratelimit-unified-representative-claim']).toBe('five_hour');
    expect(headers['anthropic-ratelimit-unified-5h-status']).toBe('rejected');
    expect(headers['anthropic-ratelimit-unified-5h-reset']).toBe(String(NOW_S));
    expect(headers['retry-after']).toBe('1');
    const weekly = simulatedRefusalHeaders(
      { claim: 'seven_day', resetsAt: NOW_S + TEN_MINUTES_S },
      NOW
    );
    expect(weekly['anthropic-ratelimit-unified-7d-utilization']).toBe('1.0');
    expect(weekly['retry-after']).toBe(String(TEN_MINUTES_S));
  });
});
