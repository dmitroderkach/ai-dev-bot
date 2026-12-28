import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { StateStore } from '../../../../clients/aws/StateStore';
import { TURN_STEPS } from '../../../../constants/turnSteps';
import { WORKER } from '../../../../constants/worker';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { FailureReporter } from '../../../../core/FailureReporter';
import { HttpError } from '../../../../errors/HttpError';
import { TelegramApiError } from '../../../../errors/TelegramApiError';
import { Chat } from '../../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { StepDetailsMessage } from '../../../../services/chat/StepDetailsMessage';
import { createTestContainer, createTranslator } from '../../../../test-utils';
import type { RichBlock } from '../../../../types/richMessage';
import type { EditOptions, InlineKeyboard } from '../../../../types/telegram';
import { WorkerChat } from '../../chat/WorkerChat';
import type { TurnState } from '../../session/WorkerState';
import { StepRecorder } from '../StepRecorder';
import { TurnStatusMessage } from '../TurnStatusMessage';
import { TurnSteps } from '../TurnSteps';

const NOW = new Date('2026-12-28T12:00:00Z');
const MESSAGE_ID = 101;
const DONE = '✅ Done in 5 s, steps: 2';
const INTERVAL = WORKER.PROGRESS_EDIT_INTERVAL_MS;
const { OPEN, HIDE } = TURN_STEPS;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
/** An output that takes a page almost alone. */
const LONG_OUTPUT = 'o'.repeat(1_500);
const i18n = createTranslator();

/** An edit of the status message: its lines (the open details: the paragraphs and the steps' summaries), its buttons. */
interface Edit {
  open: boolean;
  lines: string[];
  buttons: string[];
}

/** The status message of the worker's turns: closed, with the step details open, and its last edit. */
describe('TurnStatusMessage', () => {
  let chat: MockProxy<WorkerChat>;
  let store: MockProxy<StateStore>;
  let failures: MockProxy<FailureReporter>;
  let steps: TurnSteps;
  let status: TurnStatusMessage;
  let edits: Edit[];
  /** How Telegram takes the next edits, in order: at once unless given. */
  let answers: ((edit: Edit) => Promise<boolean>)[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    edits = [];
    answers = [];
    const container = createTestContainer();
    chat = mock<WorkerChat>();
    store = mock<StateStore>();
    failures = mock<FailureReporter>();
    container.bind(WorkerChat).toInstance(chat);
    container.bind(Chat).toInstance(chat);
    container.bind(StateStore).toInstance(store);
    container.bind(FailureReporter).toInstance(failures);
    container.bind(BestEffort).toSelf();
    container.bind(OwnerTimeZone).toSelf();
    container.bind(Config).toInstance(new Config({}));
    for (const service of [StepDetailsMessage, StepRecorder, TurnSteps, TurnStatusMessage])
      container.bind(service).toSelf();
    steps = container.get(TurnSteps);
    status = container.get(TurnStatusMessage);
    chat.call.mockResolvedValue({ message_id: MESSAGE_ID });
    const take = (edit: Edit): Promise<boolean> => {
      edits.push(edit);
      return answers.shift()?.(edit) ?? Promise.resolve(true);
    };
    chat.edit.mockImplementation((_id, text, options) =>
      take({ open: false, lines: [text], buttons: dataOf(options?.replyMarkup) })
    );
    chat.editRich.mockImplementation((_id, blocks, keyboard) =>
      take({ open: true, lines: blocks.map(lineOf), buttons: dataOf(keyboard) })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The buttons' data without the turn's id: "steps:new", "f|steps:hide", … */
  const dataOf = (keyboard?: InlineKeyboard): string[] =>
    (keyboard?.inline_keyboard ?? [])
      .flat()
      .map(({ callback_data: data }) => String(data).replace(/:[^:]+:/, ':'));
  const lineOf = (block: RichBlock): string =>
    String(block.type === 'details' ? block.summary : block.text);
  const last = (): Edit => edits.at(-1) as Edit;
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  /** A turn with "⏳ Working…" in the chat. */
  async function started(): Promise<TurnState> {
    const turn: TurnState = { progress: null, started: Date.now(), steps: 0, lastEdit: 0 };
    status.start(turn);
    await flush();
    return turn;
  }
  const lineOfStep = (n: number): string => `⏳ Working… step ${n}\nBash: echo ${n}`;
  /** A tool call and its result, as TurnTracker passes them. */
  function step(turn: TurnState): void {
    const n = ++turn.steps;
    const input = { command: `echo ${n}` };
    steps.onToolUse(turn, { id: `${turn.started}-${n}`, name: 'Bash', input });
    status.onStep(turn, lineOfStep(n));
  }
  function result(turn: TurnState, n: number, output = 'ok'): void {
    steps.onToolResult(`${turn.started}-${n}`, output, false);
    status.onResult(turn);
  }
  /** The turn's end, as TurnTracker begins it. */
  function end(turn: TurnState, line = DONE): Promise<void> {
    turn.finished = true;
    return status.end(turn, line, steps.finish(turn, line));
  }
  const press = (turn: TurnState, what: string) => status.onButton(String(turn.turnId), what);
  /** The next edit is answered only by the returned function. */
  function answeredLate(): (outcome?: boolean | Error) => void {
    let settle: (outcome: boolean | Error) => void = () => undefined;
    answers.push(
      () =>
        new Promise((resolve, reject) => {
          settle = (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome));
        })
    );
    return (outcome = true) => settle(outcome);
  }
  const fails =
    (code: number, why = '') =>
    (): Promise<boolean> =>
      Promise.reject(
        new TelegramApiError(
          `HTTP ${code} ${why}`,
          'editMessageText',
          1,
          new HttpError('', code, '', 1)
        )
      );
  const skipped = (): Promise<boolean> => Promise.resolve(false);

  /** A turn of one step with its details open. */
  async function opened(): Promise<TurnState> {
    const turn = await started();
    step(turn);
    await flush();
    await press(turn, OPEN);
    await flush();
    return turn;
  }

  describe('closed', () => {
    it("the plain line with the worker's own button; steps within the interval and results are not drawn", async () => {
      const turn = await started();
      step(turn);
      result(turn, 1);
      step(turn);
      await wait(INTERVAL * 3);
      expect(edits).toEqual([{ open: false, lines: [lineOfStep(1)], buttons: ['steps:new'] }]);
      await end(turn);
      expect(edits).toHaveLength(2);
      expect(last()).toEqual({ open: false, lines: [DONE], buttons: ['f|steps:new'] });
    });
  });

  describe('open', () => {
    it('a press: in the same message, the line of the moment first; from memory, no read of the bucket', async () => {
      const turn = await opened();
      expect(last()).toEqual({
        open: true,
        lines: [lineOfStep(1), expect.stringContaining('step 1 of 1'), '1. Bash: echo 1 · ⏳'],
        buttons: ['steps:hide', 'steps:0'],
      });
      expect(chat.editRich.mock.calls[0][0]).toBe(MESSAGE_ID);
      expect(store.getObject).not.toHaveBeenCalled();
      status.showWaiting(turn);
      await flush();
      expect(last().lines[0]).toBe(i18n.t('worker.waitingForAnswer'));
    });

    it('redraws itself on a result and on a step: one edit per interval, the last change always shown', async () => {
      const turn = await opened();
      const before = edits.length;
      result(turn, 1);
      step(turn);
      result(turn, 2);
      step(turn);
      await wait(INTERVAL - 1);
      expect(edits).toHaveLength(before);
      await wait(1);
      expect(edits).toHaveLength(before + 1);
      expect(last().lines[0]).toBe(lineOfStep(3));
      expect(last().lines.slice(2)).toEqual([
        expect.stringContaining('✅'),
        expect.stringContaining('✅'),
        expect.stringContaining('⏳'),
      ]);
      // Nothing changed since: no edit
      await wait(INTERVAL * 5);
      expect(edits).toHaveLength(before + 1);
      // After a quiet time a change is shown at once
      result(turn, 3);
      await flush();
      expect(edits).toHaveLength(before + 2);
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    });

    it('an edit that would change nothing is not sent', async () => {
      const turn = await opened();
      const before = edits.length;
      await press(turn, OPEN);
      await flush();
      expect(edits).toHaveLength(before);
    });

    it('the newest page follows the newest steps; a page chosen stays', async () => {
      const turn = await opened();
      for (let n = 1; n <= 6; n++) {
        result(turn, n, LONG_OUTPUT);
        step(turn);
      }
      await wait(INTERVAL);
      expect(last().lines.at(-1)).toContain('7. Bash');
      expect(last().buttons).toEqual(['steps:0', 'steps:hide', 'steps:1']);

      await press(turn, '0');
      await flush();
      const chosen = last().lines.slice(2);
      expect(chosen[0]).toContain('1. Bash');
      step(turn);
      await wait(INTERVAL);
      expect(last().lines[0]).toBe(lineOfStep(8));
      expect(last().lines.slice(2)).toEqual(chosen);
    });

    it('paging: a new page is shown by itself; after ◀️ nothing moves the page; ▶️ to the last page follows again', async () => {
      const turn = await opened();
      /** The numbers of the steps shown. */
      const shown = (): number[] =>
        last()
          .lines.slice(2)
          .map((line) => parseInt(line, 10));
      /** Long steps (four fill a page) up to number `n`, then the redraw. */
      async function stepsUpTo(n: number): Promise<void> {
        while (turn.steps < n) {
          result(turn, turn.steps, LONG_OUTPUT);
          step(turn);
        }
        await wait(INTERVAL);
      }
      /** A press of the button as the message carries it: ◀️ stands first, ▶️ last. */
      async function pressShown(index: number): Promise<void> {
        await press(turn, String(last().buttons.at(index)?.split(':').at(-1)));
        await flush();
      }

      await stepsUpTo(4);
      expect(shown()).toEqual([1, 2, 3, 4]);
      await stepsUpTo(6);
      expect(shown()).toEqual([5, 6]);

      await pressShown(0);
      expect(shown()).toEqual([1, 2, 3, 4]);
      await stepsUpTo(10);
      expect(shown()).toEqual([1, 2, 3, 4]);

      await pressShown(-1);
      expect(shown()).toEqual([5, 6, 7, 8]);
      await pressShown(-1);
      expect(shown()).toEqual([9, 10]);
      await stepsUpTo(14);
      expect(shown()).toEqual([13, 14]);

      // "📌" (last on the newest page) holds it while next pages begin; "▶️" leads on from there
      await pressShown(-1);
      await stepsUpTo(18);
      expect(shown()).toEqual([13, 14, 15, 16]);
      await pressShown(-1);
      expect(shown()).toEqual([17, 18]);

      // Under the final status: the page it was on; "🔍 Details" opens the last one
      await pressShown(0);
      expect(shown()).toEqual([13, 14, 15, 16]);
      await end(turn);
      expect(last().lines[0]).toBe(DONE);
      expect(shown()).toEqual([13, 14, 15, 16]);
    });

    it('"✖️ Hide": the plain line of the moment, then as if never opened', async () => {
      const turn = await opened();
      result(turn, 1);
      step(turn);
      await press(turn, HIDE);
      await flush();
      expect(last()).toEqual({ open: false, lines: [lineOfStep(2)], buttons: ['steps:new'] });
      const before = edits.length;
      result(turn, 2);
      await wait(INTERVAL * 3);
      expect(edits).toHaveLength(before);
      await end(turn);
      expect(last()).toEqual({ open: false, lines: [DONE], buttons: ['f|steps:new'] });
    });

    it('the end: the final status with the details still open, the page chosen kept, the buttons of the fast lane', async () => {
      const turn = await opened();
      result(turn, 1);
      await end(turn);
      expect(last()).toEqual({
        open: true,
        lines: [DONE, expect.stringContaining('step 1 of 1'), expect.stringContaining('✅')],
        buttons: ['f|steps:hide'],
      });
      const before = edits.length;
      await wait(INTERVAL * 3);
      expect(edits).toHaveLength(before);
    });

    it('nothing could be saved: the final status alone (no button would find a record)', async () => {
      store.put.mockRejectedValue(new Error('S3 down'));
      const turn = await opened();
      expect(last()).toMatchObject({ open: true, buttons: ['steps:hide', 'steps:0'] });
      await end(turn);
      expect(last()).toEqual({ open: false, lines: [DONE], buttons: [] });
    });

    it('a quiet turn an owner message claimed: its earlier steps too', async () => {
      const turn: TurnState = {
        progress: null,
        started: Date.now(),
        steps: 1,
        lastEdit: 0,
        quiet: true,
      };
      steps.onToolUse(turn, { id: 'q', name: 'Read', input: { file_path: '/a' } });
      expect(await press(turn, OPEN)).toBe(false);
      turn.quiet = false;
      steps.onClaimed(turn);
      status.start(turn);
      await flush();
      step(turn);
      await flush();
      await press(turn, OPEN);
      await flush();
      expect(last().lines.slice(2)).toEqual([
        expect.stringContaining('1. Read'),
        expect.stringContaining('2. Bash'),
      ]);
    });
  });

  describe('races', () => {
    it('an open redraw on its way when "✖️ Hide" is pressed: given up or not, the plain line is the last', async () => {
      const turn = await opened();
      const answer = answeredLate();
      await wait(INTERVAL);
      step(turn);
      const options = chat.editRich.mock.calls.at(-1)?.[3] as EditOptions;
      expect(options.stillWanted?.()).toBe(true);
      await press(turn, HIDE);
      expect(options.stillWanted?.()).toBe(false);
      result(turn, 1);
      answer();
      await wait(INTERVAL * 2);
      expect(edits.map(({ open }) => open)).toEqual([false, true, true, false]);
    });

    it('that redraw failed, but may have landed: the plain line is sent although it was shown before', async () => {
      const turn = await started();
      step(turn);
      await flush();
      const answer = answeredLate();
      await press(turn, OPEN);
      await press(turn, HIDE);
      answer(new Error('timeout'));
      await flush();
      expect(edits.map(({ open }) => open)).toEqual([false, true, false]);
    });

    it('quick presses: the last one wins, the ones between are not drawn', async () => {
      const turn = await started();
      step(turn);
      await flush();
      const answer = answeredLate();
      await press(turn, OPEN);
      await press(turn, HIDE);
      await press(turn, HIDE);
      await press(turn, OPEN);
      answer();
      await flush();
      expect(edits.map(({ open }) => open)).toEqual([false, true]);
    });

    it('a press between the last redraw and the final edit is a part of that edit', async () => {
      const turn = await opened();
      let saved: () => void = () => undefined;
      store.put.mockReturnValue(new Promise((resolve) => (saved = () => resolve(undefined))));
      const ended = end(turn);
      expect(await press(turn, HIDE)).toBe(true);
      const before = edits.length;
      saved();
      await ended;
      expect(edits).toHaveLength(before + 1);
      expect(last()).toEqual({ open: false, lines: [DONE], buttons: ['f|steps:new'] });
    });

    it('a press during the final edit waits for it, then is not the worker’s: the record answers', async () => {
      const turn = await opened();
      const ended = end(turn);
      const answer = answeredLate();
      await flush();
      expect(last().lines[0]).toBe(DONE);
      let taken: boolean | undefined;
      void press(turn, HIDE).then((value) => (taken = value));
      await flush();
      expect(taken).toBeUndefined();
      answer();
      await ended;
      await flush();
      expect(taken).toBe(false);
      expect(await press(turn, HIDE)).toBe(false);
      expect(last().open).toBe(true);
    });

    it('a redraw on its way at the end lands first; a waiting one is dropped', async () => {
      const turn = await opened();
      await wait(INTERVAL);
      const answer = answeredLate();
      step(turn);
      result(turn, 1);
      const ended = end(turn);
      await wait(INTERVAL * 2);
      const before = edits.length;
      answer();
      await ended;
      expect(edits).toHaveLength(before + 1);
      expect(last()).toMatchObject({ open: true, buttons: ['f|steps:hide'] });
      expect(last().lines[0]).toBe(DONE);
    });

    it('an older turn’s button while a new one runs: not the running one’s', async () => {
      const older = await opened();
      await end(older);
      await wait(1);
      const running = await opened();
      const before = edits.length;
      expect(await press(older, HIDE)).toBe(false);
      await flush();
      expect(edits).toHaveLength(before);
      expect(await press(running, HIDE)).toBe(true);
    });

    it('a turn the plan limit refused: deleted after its redraw, a late press is the record’s', async () => {
      const turn = await opened();
      const before = edits.length;
      const limited = '⛔ Claude limit reached';
      turn.finished = true;
      await status.drop(turn, limited, steps.finish(turn, limited));
      expect(chat.call).toHaveBeenLastCalledWith('deleteMessage', { message_id: MESSAGE_ID });
      expect(edits).toHaveLength(before);
      expect(await press(turn, OPEN)).toBe(false);
    });

    it('… not deletable: the short status, the details still open', async () => {
      const turn = await opened();
      chat.call.mockRejectedValueOnce(new Error('no'));
      turn.finished = true;
      await status.drop(turn, 'limit', steps.finish(turn, 'limit'));
      expect(last()).toMatchObject({ open: true, buttons: ['f|steps:hide'] });
      expect(last().lines[0]).toBe('limit');
    });

    it('cut off with its session: the last edit takes the details and the buttons over', async () => {
      const turn = await opened();
      turn.finished = true;
      await status.cutOff(turn, 'cut', steps.finish(turn, 'cut'));
      expect(last()).toMatchObject({ open: true, buttons: ['f|steps:hide'] });
      expect(await press(turn, HIDE)).toBe(false);
    });
  });

  describe('Telegram refuses the rich message', () => {
    it('a press: the steps as one document, the plain line stays; no redraw tries again', async () => {
      const turn = await started();
      step(turn);
      await flush();
      answers.push(fails(BAD_REQUEST, 'RICH_MESSAGE_INVALID'));
      await press(turn, OPEN);
      await flush();
      expect(chat.sendTextDocument).toHaveBeenCalledTimes(1);
      expect(edits.map(({ open }) => open)).toEqual([false, true]);
      result(turn, 1);
      await wait(INTERVAL);
      step(turn);
      await wait(INTERVAL * 3);
      expect(edits.map(({ open }) => open)).toEqual([false, true, false]);
      expect(last().buttons).toEqual(['steps:new']);
      expect(chat.sendTextDocument).toHaveBeenCalledTimes(1);
      // The next press tries again
      await press(turn, OPEN);
      await flush();
      expect(last().open).toBe(true);
    });

    it('a later redraw, or the final edit: the plain line in place of the details', async () => {
      const turn = await opened();
      answers.push(fails(BAD_REQUEST));
      result(turn, 1);
      await wait(INTERVAL);
      expect(last()).toEqual({ open: false, lines: [lineOfStep(1)], buttons: ['steps:new'] });
      await press(turn, OPEN);
      await flush();
      answers.push(fails(BAD_REQUEST));
      await end(turn);
      expect(last()).toEqual({ open: false, lines: [DONE], buttons: ['f|steps:new'] });
      expect(chat.sendTextDocument).toHaveBeenCalledTimes(2);
    });

    it('the message was deleted: no document, no redraw by itself', async () => {
      const turn = await opened();
      const gone = fails(BAD_REQUEST, 'message to edit not found');
      answers.push(gone, gone);
      result(turn, 1);
      await wait(INTERVAL);
      const before = edits.length;
      await wait(INTERVAL * 5);
      expect(edits).toHaveLength(before);
      expect(chat.sendTextDocument).not.toHaveBeenCalled();
    });
  });

  describe('Telegram asks to wait, or is unavailable', () => {
    it('a skipped redraw comes again by itself, at the interval, until it is shown', async () => {
      const turn = await opened();
      answers.push(skipped, fails(BAD_GATEWAY));
      const before = edits.length;
      result(turn, 1);
      await wait(INTERVAL);
      expect(edits).toHaveLength(before + 1);
      await wait(INTERVAL);
      expect(edits).toHaveLength(before + 2);
      await wait(INTERVAL);
      expect(edits).toHaveLength(before + 3);
      expect(last().lines.at(-1)).toContain('✅');
      await wait(INTERVAL * 3);
      expect(edits).toHaveLength(before + 3);
    });

    it('a skipped "✖️ Hide" too: the details never stay', async () => {
      const turn = await opened();
      answers.push(skipped);
      await press(turn, HIDE);
      await flush();
      const before = edits.length;
      await wait(INTERVAL);
      expect(edits).toHaveLength(before + 1);
      expect(last().open).toBe(false);
      await wait(INTERVAL * 3);
      expect(edits).toHaveLength(before + 1);
    });

    it('every edit of a running turn is a redraw: skipped, never waited for', async () => {
      const turn = await opened();
      await press(turn, HIDE);
      await flush();
      for (const [, , options] of chat.edit.mock.calls)
        expect(options).toMatchObject({ redraw: true });
      for (const [, , , options] of chat.editRich.mock.calls)
        expect(options).toMatchObject({ redraw: true });
    });
  });
});
