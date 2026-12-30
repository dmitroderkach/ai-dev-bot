import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockProxy } from 'vitest-mock-extended';
import { PROJECTS } from '../../../constants/projects';
import { WORKER } from '../../../constants/worker';
import { HttpError } from '../../../errors/HttpError';
import { TelegramApiError } from '../../../errors/TelegramApiError';
import { createTestContainer, useRealTimers } from '../../../test-utils';
import { WorkerLane } from '../WorkerLane';
import { WorkerSettings } from '../settings/WorkerSettings';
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
/** The server billed by the hour: up 20 minutes at NOW; the hh:mm of an ISO time (UTC). */
const HETZNER = { MINUTES_UP: 20, MINUTE_S: 60, HH_MM_START: 11, HH_MM_END: 16 } as const;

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

    it('so is a side project still being saved', () => {
      mocks.projects.busy.mockReturnValue(true);

      checkAfter(IDLE_MS);
      expect(mocks.state.stopReason).toBeNull();
    });
  });
});

/** The stop: the session saved, then the owner's interrupted task left to a scheduled task, then the exit. */
describe('WorkerLane stop', () => {
  let mocks: WorkerLaneMocks;
  let lane: WorkerLane;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    mocks = bindWorkerLaneMocks(container);
    lane = container.get(WorkerLane);
    mocks.bestEffort.run.mockImplementation((_call, action) => action());
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useRealTimers();
  });

  it.each(['idle', 'sigterm'] as const)(
    'a %s stop schedules the continuation after the save, before the exit',
    async (reason) => {
      mocks.state.requestStop(reason);

      const stopped = lane.stop();
      await vi.runAllTimersAsync();
      await stopped;

      expect(mocks.interrupted.scheduleAtStop).toHaveBeenCalledTimes(1);
      expect(mocks.persistence.save.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.interrupted.scheduleAtStop.mock.invocationCallOrder[0]
      );
      expect(process.exit).toHaveBeenCalledWith(0);
    }
  );

  it("a turn without its result is ended before the exit (its message's last edit)", async () => {
    let edited: () => void = () => undefined;
    mocks.turns.onStop.mockReturnValue(new Promise<void>((resolve) => (edited = resolve)));
    mocks.state.requestStop('sigterm');

    const stopped = lane.stop();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.turns.onStop).toHaveBeenCalledTimes(1);
    expect(process.exit).not.toHaveBeenCalled();
    edited();
    await vi.runAllTimersAsync();
    await stopped;
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it('the side projects get what is left of the stop, after the session and the continuation are safe', async () => {
    mocks.state.requestStop('sigterm');
    const stopped = lane.stop();
    await vi.runAllTimersAsync();
    await stopped;

    expect(mocks.projects.settle).toHaveBeenCalledWith(PROJECTS.STOP_WAIT_MS);
    expect(mocks.interrupted.scheduleAtStop.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.projects.settle.mock.invocationCallOrder[0]
    );
    expect(mocks.projects.tellUnfinished).not.toHaveBeenCalled();
  });

  it('a slow save of the session leaves them less, or no time; the owner is told what may be missing', async () => {
    const LEFT_MS = 5000;
    mocks.projects.settle.mockResolvedValue(false);
    mocks.persistence.save.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, PROJECTS.STOP_UNTIL_MS - LEFT_MS);
        })
    );
    mocks.state.requestStop('sigterm');
    const stopped = lane.stop();
    await vi.runAllTimersAsync();
    await stopped;

    expect(mocks.projects.settle).toHaveBeenCalledWith(LEFT_MS);
    expect(mocks.projects.tellUnfinished).toHaveBeenCalledTimes(1);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it('a failed schedule is best effort: the stop goes on', async () => {
    mocks.interrupted.scheduleAtStop.mockRejectedValue(new Error('S3 down'));
    mocks.bestEffort.run.mockImplementation(async (_call, action) => {
      try {
        return await action();
      } catch {
        return undefined;
      }
    });
    mocks.state.requestStop('idle');

    const stopped = lane.stop();
    await vi.runAllTimersAsync();
    await stopped;

    expect(process.exit).toHaveBeenCalledWith(0);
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

  it('a message received once the worker stops stays in the queue for the next start', async () => {
    mocks.queue.receive.mockReset();
    mocks.queue.receive.mockImplementation(async () => {
      mocks.state.requestStop('sigterm');
      return [{ body: JSON.stringify({ text: 'hi', date: NOW }), receiptHandle: 'r1' }];
    });

    await lane['loop']();

    expect(mocks.queue.delete).not.toHaveBeenCalled();
    expect(mocks.commands.handle).not.toHaveBeenCalled();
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

/**
 * The worker on a server billed by the started hour (Hetzner, BILLED_SINCE): dev-bot's /down and wake come through the
 * queue; a stop that leaves the server keeps it to its billed hour and says until when.
 */
describe('WorkerLane on a server billed by the hour', () => {
  const NOW_S = Math.floor(NOW / MS_PER_SECOND);
  const BILLED_SINCE_S = NOW_S - HETZNER.MINUTES_UP * HETZNER.MINUTE_S;
  const HELD_UNTIL = new Date(
    (BILLED_SINCE_S + WORKER.BILLING_HOUR_SECONDS - WORKER.PARK_LEAD_SECONDS) * MS_PER_SECOND
  );
  const HH_MM = HELD_UNTIL.toISOString().slice(HETZNER.HH_MM_START, HETZNER.HH_MM_END);
  let mocks: WorkerLaneMocks;
  let lane: WorkerLane;

  const queued = (...bodies: object[]) => {
    mocks.queue.receive.mockImplementationOnce(async () =>
      bodies.map((body, index) => ({ body: JSON.stringify(body), receiptHandle: `r${index}` }))
    );
    mocks.queue.receive.mockImplementation(async () => {
      mocks.state.requestStop('idle');
      return [];
    });
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    mocks = bindWorkerLaneMocks(container, { BILLED_SINCE: String(BILLED_SINCE_S) });
    container.get<MockProxy<WorkerSettings>>(WorkerSettings).ownerTimeZone.mockReturnValue('UTC');
    lane = container.get(WorkerLane);
    mocks.bestEffort.run.mockImplementation((_call, action) => action());
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useRealTimers();
  });

  it('a wake is taken off the queue and does nothing', async () => {
    queued({ wake: true, date: NOW_S });

    await lane['loop']();

    expect(mocks.queue.delete).toHaveBeenCalledTimes(1);
    expect(mocks.commands.handle).not.toHaveBeenCalled();
    expect(mocks.state.stopReason).toBe('idle');
  });

  it("dev-bot's /down stops this process; one sent before it started was an earlier one's", async () => {
    queued({ down: true, date: NOW_S - HETZNER.MINUTE_S });
    await lane['loop']();
    expect(mocks.state.stopReason).toBe('idle');

    mocks.state.stopReason = null;
    queued({ down: true, date: NOW_S }, { text: 'later', date: NOW });
    await lane['loop']();
    expect(mocks.state.stopReason).toBe('down');
    expect(mocks.commands.handle).not.toHaveBeenCalled();
  });

  it.each(['down', 'idle'] as const)(
    'a %s stop keeps the server to its billed hour and says until when',
    async (reason) => {
      mocks.state.requestStop(reason);

      const stopped = lane.stop();
      await vi.runAllTimersAsync();
      await stopped;

      expect(mocks.state.serverUntil).toBe(HELD_UNTIL.toISOString());
      expect(mocks.chat.say.mock.calls.at(-1)?.[0]).toContain(HH_MM);
      expect(process.exit).toHaveBeenCalledWith(0);
    }
  );

  it('SIGTERM (the server going away) keeps nothing', async () => {
    mocks.state.requestStop('sigterm');

    const stopped = lane.stop();
    await vi.runAllTimersAsync();
    await stopped;

    expect(mocks.state.serverUntil).toBeNull();
    expect(mocks.chat.say.mock.calls.at(-1)?.[0]).not.toContain(HH_MM);
  });
});
