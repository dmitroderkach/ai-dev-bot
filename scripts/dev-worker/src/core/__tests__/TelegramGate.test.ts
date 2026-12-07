import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockProxy } from 'vitest-mock-extended';
import { TELEGRAM } from '../../constants/telegram';
import { Clock } from '../Clock';
import { TelegramGate } from '../TelegramGate';
import { createTestContainer } from '../../test-utils';
import { createInstantClock } from './__mocks__/clock.mock';

const START = 1_000_000;
const PAUSE_MS = 3000;
const DEADLINE_MS = 1000;
const STEP_MS = 500;

describe('TelegramGate', () => {
  let clock: MockProxy<Clock>;
  let gate: TelegramGate;

  beforeEach(() => {
    clock = createInstantClock(START);
    const container = createTestContainer();
    container.bind(Clock).toInstance(clock);
    container.bind(TelegramGate).toSelf();
    gate = container.get(TelegramGate);
  });

  it('open by default: no wait', async () => {
    expect(gate.pausedForMs()).toBe(0);
    await expect(gate.waitOpen()).resolves.toBe(true);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it('a pause holds until its end; a shorter one never shortens it', async () => {
    gate.pause(PAUSE_MS);
    gate.pause(STEP_MS);
    expect(gate.pausedForMs()).toBe(PAUSE_MS);
    await expect(gate.waitOpen()).resolves.toBe(true);
    expect(clock.sleep).toHaveBeenCalledWith(PAUSE_MS);
    expect(gate.pausedForMs()).toBe(0);
  });

  it('a pause longer than a call may wait: no wait at all', async () => {
    gate.pause(TELEGRAM.RATE_LIMIT_MAX_WAIT_MS + STEP_MS);
    await expect(gate.waitOpen()).resolves.toBe(false);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it("never past the lane's deadline", async () => {
    gate.setDeadline(START + DEADLINE_MS);
    expect(gate.maxWaitMs()).toBe(DEADLINE_MS);
    gate.pause(PAUSE_MS);
    await expect(gate.waitOpen()).resolves.toBe(false);
    gate.setDeadline(null);
    expect(gate.maxWaitMs()).toBe(TELEGRAM.RATE_LIMIT_MAX_WAIT_MS);
  });

  it('an outage: from the first failure to the next answer, heard once by the listeners', () => {
    const recovered = vi.fn();
    gate.onRecovered(recovered);
    gate.answered();
    expect(recovered).not.toHaveBeenCalled();
    gate.failed();
    clock.now.mockReturnValue(START + STEP_MS);
    gate.failed();
    expect(gate.outageSince).toBe(START);
    gate.answered();
    gate.answered();
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(recovered).toHaveBeenCalledWith(START);
    expect(gate.outageSince).toBeNull();
  });
});
