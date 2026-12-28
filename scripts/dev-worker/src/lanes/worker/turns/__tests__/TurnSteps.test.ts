import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { StateStore } from '../../../../clients/aws/StateStore';
import { TURN_STEPS } from '../../../../constants/turnSteps';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { FailureReporter } from '../../../../core/FailureReporter';
import { createTestContainer } from '../../../../test-utils';
import type { TurnStepsRecord } from '../../../../types/turnSteps';
import type { TurnState } from '../../session/WorkerState';
import { StepRecorder } from '../StepRecorder';
import { TurnSteps } from '../TurnSteps';

const NOW = new Date('2026-12-28T12:00:00Z');
const OWN_SECRET = 'the-worker-own-secret-value';
const { SAVE_INTERVAL_MS, FINAL_SAVE_WAIT_MS, RECORD_MAX_BYTES, KEY_PREFIX } = TURN_STEPS;
const STATUS = '✅ Done in 2 s, steps: 2';
/** Under the running turn: the worker's own button. */
const BUTTON = {
  inline_keyboard: [
    [
      {
        text: '🔍 Details',
        callback_data: expect.stringMatching(/^steps:[a-z0-9-]{36}:new$/) as string,
      },
    ],
  ],
};

/** The steps of the main turn kept for "🔍 Details". */
describe('TurnSteps', () => {
  let store: MockProxy<StateStore>;
  let failures: MockProxy<FailureReporter>;
  let steps: TurnSteps;

  function build(env: Record<string, string> = {}): void {
    const container = createTestContainer();
    store = mock<StateStore>();
    failures = mock<FailureReporter>();
    container.bind(StateStore).toInstance(store);
    container.bind(FailureReporter).toInstance(failures);
    container.bind(BestEffort).toSelf();
    container.bind(Config).toInstance(new Config(env));
    container.bind(StepRecorder).toSelf();
    container.bind(TurnSteps).toSelf();
    steps = container.get(TurnSteps);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    build();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const newTurn = (more: Partial<TurnState> = {}): TurnState => ({
    progress: null,
    started: Date.now(),
    steps: 0,
    lastEdit: 0,
    ...more,
  });
  /** A tool call as TurnTracker counts and passes it. */
  function call(turn: TurnState, id: string, command = `echo ${id}`): void {
    turn.steps++;
    steps.onToolUse(turn, { id, name: 'Bash', input: { command } });
  }
  /** The records written so far, oldest first. */
  const written = (): TurnStepsRecord[] =>
    store.put.mock.calls.map(([, body]) => JSON.parse(String(body)) as TurnStepsRecord);
  const last = (): TurnStepsRecord => written().at(-1) as TurnStepsRecord;
  /** The next write is answered only when the returned function is called. */
  function heldWrite(): (error?: Error) => void {
    let settle: (error?: Error) => void = () => undefined;
    store.put.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          settle = (error) => (error ? reject(error) : resolve(undefined));
        })
    );
    return (error) => settle(error);
  }

  describe('the record', () => {
    it('every step with its input, result, status and time, one object per turn', async () => {
      const turn = newTurn();
      call(turn, 'a');
      call(turn, 'b');
      vi.advanceTimersByTime(1500);
      steps.onToolResult('b', [{ type: 'text', text: 'failed' }, { type: 'image' }], true);
      steps.onToolResult('a', 'done', false);
      await steps.finish(turn, STATUS);

      const record = last();
      expect(record).toEqual({
        version: TURN_STEPS.VERSION,
        turnId: expect.stringMatching(/^[a-z0-9-]{36}$/),
        started: NOW.getTime(),
        updatedAt: NOW.getTime() + 1500,
        finished: true,
        statusLine: STATUS,
        steps: [
          {
            n: 1,
            name: 'Bash',
            input: { command: 'echo a' },
            startedAt: NOW.getTime(),
            ms: 1500,
            status: 'ok',
            output: 'done',
          },
          {
            n: 2,
            name: 'Bash',
            input: { command: 'echo b' },
            startedAt: NOW.getTime(),
            ms: 1500,
            status: 'error',
            output: 'failed\n[image]',
          },
        ],
      });
      expect(new Set(store.put.mock.calls.map(([key]) => key))).toEqual(
        new Set([`${KEY_PREFIX}${record.turnId}.json`])
      );
    });

    it("the worker's own secrets never reach it", async () => {
      build({ TELEGRAM_BOT_TOKEN: OWN_SECRET });
      const turn = newTurn();
      call(turn, 'a', `echo ${OWN_SECRET}`);
      steps.onToolResult('a', OWN_SECRET, false);
      await steps.finish(turn, STATUS);
      expect(JSON.stringify(written())).not.toContain(OWN_SECRET);
    });

    it('the default Bash timeout the worker sets for Claude Code', async () => {
      build({ BASH_DEFAULT_TIMEOUT_MS: '300000' });
      const turn = newTurn();
      call(turn, 'a');
      await steps.finish(turn, STATUS);
      expect(last().bashTimeoutMs).toBe(300_000);
    });

    it('results of an ended turn, of the turn before and of unknown calls are ignored', async () => {
      steps.onToolResult('nobody', 'x', false);
      const first = newTurn();
      call(first, 'a');
      await steps.finish(first, STATUS);
      steps.onToolResult('a', 'late', false);
      const second = newTurn();
      call(second, 'b');
      steps.onToolResult('a', 'late', false);
      await steps.finish(second, STATUS);
      const [running, ended, , other] = written();
      expect(ended.steps).toEqual(running.steps);
      expect(ended.steps[0].status).toBe('running');
      expect(other.steps.map(({ output }) => output)).toEqual([null]);
      expect(other.turnId).not.toBe(ended.turnId);
    });

    it('a huge turn stays within the size, the newest steps whole', async () => {
      const turn = newTurn();
      const output = 'o'.repeat(6_000);
      const COUNT = 400;
      for (let i = 1; i <= COUNT; i++) {
        call(turn, String(i));
        steps.onToolResult(String(i), output, false);
      }
      await steps.finish(turn, STATUS);
      expect(Buffer.byteLength(JSON.stringify(last()))).toBeLessThan(RECORD_MAX_BYTES + 1_000);
      expect(last().steps).toHaveLength(COUNT);
      expect(last().steps[0]).toMatchObject({ output: null, outputDropped: true });
      expect(last().steps.at(-1)).toMatchObject({ output });
    });
  });

  describe('the writes', () => {
    it('at once with the first step, then at most every SAVE_INTERVAL_MS while steps change', async () => {
      const turn = newTurn();
      call(turn, 'a');
      expect(written()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      steps.onToolResult('a', 'done', false);
      call(turn, 'b');
      await vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS - 1_001);
      expect(written()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(written()).toHaveLength(2);
      expect(last()).toMatchObject({ finished: false });
      expect(last().steps.map(({ status }) => status)).toEqual(['ok', 'running']);
      // Nothing changed since: nothing written
      await vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS * 3);
      expect(written()).toHaveLength(2);
    });

    it('a slow write: the next state goes after it, never beside it; the end is the last one', async () => {
      const turn = newTurn();
      const answer = heldWrite();
      call(turn, 'a');
      call(turn, 'b');
      await vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS * 2);
      steps.onToolResult('b', 'done', false);
      expect(written()).toHaveLength(1);

      const finished = steps.finish(turn, STATUS);
      await vi.advanceTimersByTimeAsync(1);
      expect(written()).toHaveLength(1);
      answer();
      expect(await finished).toEqual(last());
      expect(written()).toHaveLength(2);
      expect(last()).toMatchObject({ finished: true });
      await vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS * 2);
      expect(written()).toHaveLength(2);
    });

    it('changes during a slow write go with the next one', async () => {
      const turn = newTurn();
      const answer = heldWrite();
      call(turn, 'a');
      await vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS);
      call(turn, 'b');
      answer();
      await vi.advanceTimersByTimeAsync(0);
      expect(written().map((record) => record.steps.length)).toEqual([1, 2]);
    });
  });

  describe('"🔍 Details"', () => {
    it('from the first step on, for that turn only', async () => {
      const turn = newTurn();
      expect(steps.keyboard(turn)).toBeUndefined();
      await expect(steps.finish(turn, STATUS)).resolves.toBeUndefined();
      call(turn, 'a');
      expect(steps.keyboard(turn)).toEqual(BUTTON);
      expect(steps.keyboard(newTurn())).toBeUndefined();
      expect(turn.turnId).toBe(last().turnId);
      expect(store.put).toHaveBeenCalledTimes(1);
    });

    it('nothing could be saved: no button, the failure counted; saved later: the button again', async () => {
      const turn = newTurn();
      store.put.mockRejectedValueOnce(new Error('S3 down'));
      call(turn, 'a');
      await vi.advanceTimersByTimeAsync(0);
      expect(failures.bestEffortFailed).toHaveBeenCalledTimes(1);
      expect(steps.keyboard(turn)).toBeUndefined();
      call(turn, 'b');
      await vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS);
      expect(steps.keyboard(turn)).toEqual(BUTTON);
    });

    it('the end with nothing ever saved: none', async () => {
      const turn = newTurn();
      store.put.mockRejectedValue(new Error('S3 down'));
      call(turn, 'a');
      await expect(steps.finish(turn, STATUS)).resolves.toBeUndefined();
    });

    it('only the last write fails: the details stay, for what was saved', async () => {
      const turn = newTurn();
      call(turn, 'a');
      await vi.advanceTimersByTimeAsync(0);
      store.put.mockRejectedValue(new Error('S3 down'));
      await expect(steps.finish(turn, STATUS)).resolves.toMatchObject({
        turnId: turn.turnId,
        finished: true,
        statusLine: STATUS,
      });
    });

    it('a last write that hangs holds the end up for FINAL_SAVE_WAIT_MS at most', async () => {
      const turn = newTurn();
      call(turn, 'a');
      await vi.advanceTimersByTimeAsync(0);
      const answer = heldWrite();
      let record: unknown = 'waiting';
      const finished = steps.finish(turn, STATUS).then((value) => (record = value));
      await vi.advanceTimersByTimeAsync(FINAL_SAVE_WAIT_MS - 1);
      expect(record).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(record).toMatchObject({ finished: true, statusLine: STATUS });
      answer();
      await finished;
    });
  });

  describe('a quiet turn', () => {
    it('writes nothing and has no button', async () => {
      const turn = newTurn({ quiet: true });
      call(turn, 'a');
      steps.onToolResult('a', 'done', false);
      await vi.advanceTimersByTimeAsync(SAVE_INTERVAL_MS * 2);
      await expect(steps.finish(turn, STATUS)).resolves.toBeUndefined();
      expect(store.put).not.toHaveBeenCalled();
    });

    it("claimed by an owner's message: its earlier steps count too", async () => {
      const turn = newTurn({ quiet: true });
      call(turn, 'a');
      turn.quiet = false;
      steps.onClaimed(turn);
      expect(written().map((record) => record.steps.length)).toEqual([1]);
      expect(steps.keyboard(turn)).toEqual(BUTTON);
      // One without steps yet: nothing to write
      steps.onClaimed(newTurn());
      expect(written()).toHaveLength(1);
    });
  });

  it('the steps so far, for the message of the running turn only; nothing is left after its end', async () => {
    build({ TELEGRAM_BOT_TOKEN: OWN_SECRET });
    const turn = newTurn();
    expect(steps.record(turn)).toBeUndefined();
    call(turn, 'a', `echo ${OWN_SECRET}`);
    call(turn, 'b');
    steps.onToolResult('a', 'done', false);
    const record = steps.record(turn);
    expect(record).toMatchObject({ turnId: turn.turnId, finished: false });
    expect(record).not.toHaveProperty('statusLine');
    expect(record?.steps.map(({ status }) => status)).toEqual(['ok', 'running']);
    expect(JSON.stringify(record)).not.toContain(OWN_SECRET);
    expect(steps.masked(`⏳ Working… step 1\nBash: echo ${OWN_SECRET}`)).not.toContain(OWN_SECRET);
    expect(steps.record(newTurn())).toBeUndefined();

    await steps.finish(turn, STATUS);
    expect(steps.record(turn)).toBeUndefined();
    expect(steps['log']).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
