import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { WorkerLane } from '../WorkerLane';
import type { TurnState } from '../WorkerState';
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
  });
});
