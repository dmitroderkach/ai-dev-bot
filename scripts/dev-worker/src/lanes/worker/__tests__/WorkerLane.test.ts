import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../../errors/HttpError';
import { TelegramApiError } from '../../../errors/TelegramApiError';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { WorkerLane } from '../WorkerLane';
import type { TurnState } from '../session/WorkerState';
import {
  bindWorkerLaneMocks,
  TEST_IDLE_SECONDS,
  type WorkerLaneMocks,
} from './__mocks__/WorkerLane.mock';

const MS_PER_SECOND = 1000;
const IDLE_MS = TEST_IDLE_SECONDS * MS_PER_SECOND;
const NOW = Date.parse('2026-12-07T00:11:00Z');
const ALMOST = IDLE_MS - MS_PER_SECOND;
const BACKGROUND_TASK = { type: 'bash', description: 'watch', since: 0 };
const TURN: TurnState = { progress: null, started: NOW, steps: 0, lastEdit: 0 };
const BAD_GATEWAY = 502;
const ATTEMPTS = 3;

/** The worker's idle stop: IDLE_TIMEOUT_SECONDS without work, or, under Claude's plan limit, without the owner. */
describe('WorkerLane idle stop', () => {
  let mocks: WorkerLaneMocks;
  let lane: WorkerLane;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    mocks = bindWorkerLaneMocks(container);
    lane = container.get(WorkerLane);
  });

  afterEach(useRealTimers);

  /** One run of the idle check `elapsed` ms after the last activity. */
  function checkAfter(elapsed: number): void {
    vi.setSystemTime(NOW + elapsed);
    lane['checkLimits']();
  }

  describe('without a plan limit', () => {
    it('no turn and no background task for the idle time: it stops', () => {
      checkAfter(ALMOST);
      expect(mocks.state.stopReason).toBeNull();

      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBe('idle');
    });

    it('a running background task or turn keeps it up', () => {
      mocks.state.backgroundTasks.set('t1', BACKGROUND_TASK);
      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBeNull();

      mocks.state.backgroundTasks.clear();
      mocks.state.turn = TURN;
      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBeNull();
    });
  });

  describe('while the plan limit that refused a turn lasts', () => {
    beforeEach(() => {
      mocks.state.backgroundTasks.set('t1', BACKGROUND_TASK);
      mocks.limits.limitedSince.mockReturnValue(NOW);
    });

    it('background tasks and the turns their notifications start do not keep it up: it stops', () => {
      mocks.state.turn = TURN;
      mocks.state.lastActivity = NOW + ALMOST;

      checkAfter(ALMOST);
      expect(mocks.state.stopReason).toBeNull();

      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBe('idle');
    });

    it("the owner's message during the limit starts the idle time again", () => {
      mocks.state.lastOwnerActivity = NOW + ALMOST;

      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBeNull();

      checkAfter(ALMOST + IDLE_MS);
      expect(mocks.state.stopReason).toBe('idle');
    });

    it('a voice reply still on its way is waited for', () => {
      mocks.pendingVoices.busy.mockReturnValue(true);

      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBeNull();
    });

    it("waiting for the reset to continue the owner's task: up until it continues, then the idle rules again", () => {
      mocks.interrupted.waiting.mockReturnValue(true);

      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBeNull();

      mocks.interrupted.waiting.mockReturnValue(false);
      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBe('idle');
    });
  });
});

/** The boundary of each queued message. */
describe('WorkerLane message boundary', () => {
  let mocks: WorkerLaneMocks;
  let lane: WorkerLane;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    mocks = bindWorkerLaneMocks(container);
    lane = container.get(WorkerLane);
    mocks.bestEffort.run.mockImplementation((_call, action) => action());
    // One owner message, then the worker stops
    mocks.queue.receive.mockImplementationOnce(async () => {
      return [{ body: JSON.stringify({ text: 'hi', date: NOW }), receiptHandle: 'r1' }];
    });
    mocks.queue.receive.mockImplementation(async () => {
      mocks.state.requestStop('sigterm');
      return [];
    });
  });

  afterEach(useRealTimers);

  it('a failure caused by Telegram being unavailable: counted for the one outage line, no line through Telegram now', async () => {
    const error = new TelegramApiError(
      'Telegram sendMessage: HTTP 502',
      'sendMessage',
      ATTEMPTS,
      new HttpError('HTTP 502', BAD_GATEWAY, '', ATTEMPTS)
    );
    mocks.commands.handle.mockRejectedValueOnce(error);

    await lane['loop']();

    expect(mocks.failures.critical).toHaveBeenCalledWith(
      expect.objectContaining({ what: 'failure.handleMessage', service: 'Telegram', error })
    );
    expect(mocks.chat.say).not.toHaveBeenCalled();
    expect(mocks.failures.reported).not.toHaveBeenCalled();
  });

  it('any other failure: the worker error line, reported as before', async () => {
    mocks.commands.handle.mockRejectedValueOnce(new Error('broken'));

    await lane['loop']();

    expect(mocks.chat.say).toHaveBeenCalledTimes(1);
    expect(mocks.failures.reported).toHaveBeenCalledWith(
      expect.objectContaining({ what: 'failure.handleMessage', service: 'Worker' })
    );
    expect(mocks.failures.critical).not.toHaveBeenCalled();
  });
});
