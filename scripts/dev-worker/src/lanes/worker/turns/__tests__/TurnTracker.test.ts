import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER } from '../../../../constants/worker';
import { HttpError } from '../../../../errors/HttpError';
import { TelegramApiError } from '../../../../errors/TelegramApiError';
import { Translator } from '../../../../i18n/Translator';
import { createTestContainer } from '../../../../test-utils';
import type { ContextUsage } from '../../../../types/settings';
import type { TurnStepsRecord } from '../../../../types/turnSteps';
import { ownerReason } from '../../../../utils/OwnerErrorText';
import type { AgentView } from '../../session/WorkerState';
import { TurnTracker } from '../TurnTracker';
import {
  bindTurnDeliveryMocks,
  SENT_MESSAGE_ID,
  TEST_TTS_KEY,
  type TurnDeliveryMocks,
} from '../../__tests__/__mocks__/TurnTracker.mock';

const NOW = new Date('2026-12-06T12:00:00Z');
const TURN_SECONDS = 7;
const MS_PER_SECOND = 1000;
const ANSWER = 'All done.';
const SPOKEN = 'Done, in short.';
const PROMPT = 'fix the build';
const RETRY_ID = 'r1';
const LIMIT_TEXT = '⛔ plan limit until 15:00';
const SDK_LIMIT_TEXT = "You've hit your 5-hour limit · resets 1am (UTC)";
/** The line of an owner's task the limit interrupted, which continues by itself. */
const CONTINUATION = {
  text: '⛔ plan limit until 15:00\n⏯ continues at 15:01',
  keyboard: { inline_keyboard: [[{ text: "✖️ Don't continue", callback_data: 'f|lc:wait' }]] },
};
const TOOL = 'Bash: npm test';
/** A background task's notification Claude got, and the line of a refusal in a limit episode already begun. */
const NOTIFICATION = '[Background task "Tests" (bg-2) completed: exit code 0]';
const QUEUED_LINE = '📥 Queued: it goes to Claude at 15:01.';
const BACKGROUND_TASK = { type: 'bash', description: 'watch', since: 0 };
const BAD_GATEWAY = 502;
const BAD_REQUEST = 400;
const ATTEMPTS = 3;
const AFTER_COMPACT: ContextUsage = { percentage: 12, totalTokens: 24_000 };
const VIEW: AgentView = {
  taskId: 'a1',
  steps: [],
  stepsMessage: null,
  texts: [],
  sending: Promise.resolve(),
};

/** The worker's turns in the chat: "⏳ Working…", its steps, the final status and the answer. */
describe('TurnTracker', () => {
  let mocks: TurnDeliveryMocks;
  let turns: TurnTracker;
  let i18n: Translator;

  function build(env: Record<string, string> = {}): void {
    const container = createTestContainer();
    mocks = bindTurnDeliveryMocks(container);
    Object.assign(mocks.env, env);
    container.bind(TurnTracker).toSelf();
    turns = container.get(TurnTracker);
    i18n = container.get(Translator);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    build();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The text "⏳ Working…" was last edited to. */
  const lastStatus = (): string => String(mocks.workerChat.edit.mock.calls.at(-1)?.[1]);

  /** A turn started and its "⏳ Working…" sent. */
  async function started(): Promise<void> {
    const turn = turns.ensureTurn();
    await turn.progressSent;
  }

  describe('the progress line', () => {
    it('a turn sends "⏳ Working…" once and publishes the activity', async () => {
      await started();
      turns.ensureTurn();
      expect(mocks.workerChat.call).toHaveBeenCalledTimes(1);
      expect(mocks.workerChat.call).toHaveBeenCalledWith('sendMessage', {
        text: i18n.t('worker.working'),
      });
      expect(mocks.activity.publishActivity).toHaveBeenCalledWith(true);
      expect(mocks.state.turn?.progress?.message_id).toBe(SENT_MESSAGE_ID);
    });

    it('tool steps edit it at most every PROGRESS_EDIT_INTERVAL_MS, with the background tasks counted', async () => {
      await started();
      vi.advanceTimersByTime(WORKER.PROGRESS_EDIT_INTERVAL_MS);
      mocks.state.backgroundTasks.set('t1', BACKGROUND_TASK);
      turns.onToolUse(TOOL);
      turns.onToolUse(TOOL);
      expect(mocks.workerChat.edit).toHaveBeenCalledTimes(1);
      expect(lastStatus()).toBe(
        i18n.t('worker.workingStep', {
          step: 1,
          what: TOOL,
          background: i18n.t('worker.workingBackground', { count: 1 }),
        })
      );
      expect(mocks.state.currentStep).toBe(TOOL);
      expect(mocks.state.turn?.steps).toBe(2);
      // A redraw: skipped while Telegram asks to wait, its retries given up once the turn ended
      expect(mocks.workerChat.edit.mock.calls[0][2]).toEqual({
        redraw: true,
        stillWanted: expect.any(Function),
      });
    });

    it('something waits for the owner: the running turn\'s "⏳ Working…" points at the question', async () => {
      turns.showWaiting();
      expect(mocks.workerChat.edit).not.toHaveBeenCalled();

      await started();
      turns.showWaiting();
      expect(mocks.workerChat.edit).toHaveBeenCalledWith(
        SENT_MESSAGE_ID,
        i18n.t('worker.waitingForAnswer'),
        expect.objectContaining({ redraw: true })
      );
    });

    it('a quiet turn shows nothing until an owner message claims it', () => {
      turns.ensureTurn({ quiet: true });
      expect(mocks.workerChat.call).not.toHaveBeenCalled();
      turns.claimQuietTurn();
      turns.claimQuietTurn();
      expect(mocks.workerChat.call).toHaveBeenCalledTimes(1);
    });
  });

  /** The final status always wins over a step edit Telegram answers late (seen live, 2026-12-07). */
  describe('a slow Telegram', () => {
    /** The texts "⏳ Working…" was edited to, in order. */
    const edits = (): string[] => mocks.workerChat.edit.mock.calls.map(([, text]) => text);

    /** The final status of a successful turn of `steps` steps that took no time. */
    const done = (steps: number): string =>
      i18n.t('worker.turnSummary', {
        status: i18n.t('worker.turnDone'),
        seconds: 0,
        steps,
        background: '',
      });

    const step = (index: number, what: string): string =>
      i18n.t('worker.workingStep', { step: index, what, background: '' });

    /** The next edit is answered only when the returned function is called. */
    function answeredLate(): () => void {
      let answer: (taken: boolean) => void = () => undefined;
      mocks.workerChat.edit.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          })
      );
      return () => answer(true);
    }

    beforeEach(() => {
      mocks.workerChat.edit.mockResolvedValue(true);
    });

    it('a step edit answered after the turn ended: the final status goes after it, as the last edit', async () => {
      await started();
      const answerStep = answeredLate();
      turns.onToolUse(TOOL);

      const finished = turns.finishTurn({ subtype: 'success', result: ANSWER });
      await vi.runAllTimersAsync();
      expect(edits()).toEqual([step(1, TOOL)]);
      expect(mocks.workerChat.say).not.toHaveBeenCalled();

      answerStep();
      await finished;
      expect(edits()).toEqual([step(1, TOOL), done(1)]);
      expect(mocks.workerChat.say).toHaveBeenCalledWith(ANSWER);
    });

    it('a redraw not yet sent when the turn ends is dropped; a retry of the one on its way is given up', async () => {
      await started();
      const answerStep = answeredLate();
      turns.onToolUse(TOOL);
      const { stillWanted } = mocks.workerChat.edit.mock.calls[0][2] ?? {};
      turns.showWaiting();
      expect(stillWanted?.()).toBe(false);

      const finished = turns.finishTurn({ subtype: 'success', result: ANSWER });
      answerStep();
      await finished;
      expect(edits()).toEqual([step(1, TOOL), done(1)]);
    });

    it('the step on its way stays wanted until the turn ends', async () => {
      await started();
      const answerStep = answeredLate();
      turns.onToolUse(TOOL);
      const { stillWanted } = mocks.workerChat.edit.mock.calls[0][2] ?? {};
      expect(stillWanted?.()).toBe(true);

      const finished = turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(stillWanted?.()).toBe(false);
      answerStep();
      await finished;
    });

    it('steps while one is on its way: only the newest goes after it', async () => {
      const NEXT_TOOL = 'Read: package.json';
      const LAST_TOOL = 'Edit: package.json';
      await started();
      const answerStep = answeredLate();
      turns.onToolUse(TOOL);
      vi.advanceTimersByTime(WORKER.PROGRESS_EDIT_INTERVAL_MS);
      turns.onToolUse(NEXT_TOOL);
      vi.advanceTimersByTime(WORKER.PROGRESS_EDIT_INTERVAL_MS);
      turns.onToolUse(LAST_TOOL);
      expect(edits()).toEqual([step(1, TOOL)]);

      answerStep();
      await vi.runAllTimersAsync();
      expect(edits()).toEqual([step(1, TOOL), step(3, LAST_TOOL)]);
      expect(mocks.state.turn?.redraws).toBeUndefined();
    });

    it('a refused turn: "⏳ Working…" is deleted only after the step edit on its way', async () => {
      await started();
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.limits.limitMessage.mockReturnValue(LIMIT_TEXT);
      const answerStep = answeredLate();
      turns.onToolUse(TOOL);

      const finished = turns.finishTurn({
        subtype: 'success',
        is_error: true,
        result: SDK_LIMIT_TEXT,
      });
      await vi.runAllTimersAsync();
      expect(mocks.workerChat.call).not.toHaveBeenCalledWith('deleteMessage', expect.anything());

      answerStep();
      await finished;
      expect(mocks.workerChat.call).toHaveBeenCalledWith('deleteMessage', {
        message_id: SENT_MESSAGE_ID,
      });
    });
  });

  /** "🔍 Details" (TurnSteps): every edit of the status names it again, or Telegram drops it. */
  describe("the steps' details", () => {
    const DETAILS = { inline_keyboard: [[{ text: '🔍', callback_data: 'steps:x:new' }]] };
    /** The record of an ended turn, as TurnSteps.finish gives it. */
    const RECORD: TurnStepsRecord = {
      version: 1,
      turnId: 'x',
      started: 0,
      updatedAt: 0,
      finished: true,
      steps: [],
    };
    const CALL = { id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } };
    const buttons = () => mocks.workerChat.edit.mock.calls.map(([, , options]) => options);

    beforeEach(() => {
      mocks.workerChat.edit.mockResolvedValue(true);
    });

    it('the call and its result go to them; the button under each step and the wait for the owner', async () => {
      await started();
      const turn = mocks.state.turn;
      mocks.steps.keyboard.mockReturnValue(DETAILS);
      turns.onToolUse(TOOL, CALL);
      expect(mocks.steps.onToolUse).toHaveBeenCalledExactlyOnceWith(turn, CALL);
      turns.onToolResult(CALL.id, 'ok', false);
      expect(mocks.steps.onToolResult).toHaveBeenCalledExactlyOnceWith(CALL.id, 'ok', false);
      await vi.runAllTimersAsync();
      turns.showWaiting();
      expect(buttons()).toEqual([
        expect.objectContaining({ redraw: true, replyMarkup: DETAILS }),
        expect.objectContaining({ redraw: true, replyMarkup: DETAILS }),
      ]);
    });

    it.each([
      ['worker.turnDone', { subtype: 'success', result: ANSWER }, {}],
      ['worker.turnFailed', { subtype: 'error_during_execution', is_error: true }, {}],
      [
        'worker.turnStoppedStatus',
        { subtype: 'error_during_execution', is_error: true },
        { stoppedByOwner: true },
      ],
      [
        'worker.turnSuperseded',
        { subtype: 'error_during_execution', is_error: true },
        { deliveredMidTurn: true },
      ],
    ] as const)(
      'the final status (%s) goes into the record; its line has the button',
      async (status, result, state) => {
        await started();
        const turn = mocks.state.turn;
        Object.assign(mocks.state, state);
        mocks.steps.finish.mockResolvedValue(RECORD);
        await turns.finishTurn(result);
        expect(mocks.steps.finish).toHaveBeenCalledExactlyOnceWith(
          turn,
          expect.stringContaining(i18n.t(status))
        );
        expect(mocks.details.closeEnded).toHaveBeenCalledExactlyOnceWith(SENT_MESSAGE_ID, RECORD);
        expect(mocks.workerChat.edit).not.toHaveBeenCalled();
      }
    );

    it('the last write starts with the end of the turn; the final status waits for its outcome', async () => {
      await started();
      const turn = mocks.state.turn;
      let settle: (value: undefined) => void = () => undefined;
      mocks.steps.finish.mockReturnValue(new Promise((resolve) => (settle = resolve)));
      const finished = turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.steps.finish).toHaveBeenCalledExactlyOnceWith(turn, expect.any(String));
      await vi.runAllTimersAsync();
      expect(mocks.workerChat.edit).not.toHaveBeenCalled();
      settle(undefined);
      await finished;
      expect(buttons()).toEqual([undefined]);
      expect(mocks.workerChat.say).toHaveBeenCalledWith(ANSWER);
    });

    it('a claimed quiet turn: its steps so far count', () => {
      const turn = turns.ensureTurn({ quiet: true });
      turns.claimQuietTurn();
      expect(mocks.steps.onClaimed).toHaveBeenCalledExactlyOnceWith(turn);
    });

    it.each([
      ['the session lost', 'worker.turnFailed', () => turns.onSessionLost()],
      ['the worker stops', 'worker.turnStoppedStatus', () => turns.onStop()],
    ] as const)(
      '%s: the turn is over, its message keeps no dead button',
      async (_how, status, end) => {
        await started();
        const turn = mocks.state.turn;
        mocks.steps.finish.mockResolvedValue(RECORD);
        void end();
        expect(mocks.state.turn).toBeNull();
        await vi.runAllTimersAsync();
        expect(mocks.steps.finish).toHaveBeenCalledExactlyOnceWith(
          turn,
          expect.stringContaining(i18n.t(status))
        );
        expect(mocks.details.closeEnded).toHaveBeenCalledExactlyOnceWith(SENT_MESSAGE_ID, RECORD);
        // No turn any more: nothing to end
        await turns.onStop();
        expect(mocks.steps.finish).toHaveBeenCalledTimes(1);
      }
    );

    it('a turn cut off before its first step stays as it is; a quiet one has no message', async () => {
      await started();
      await turns.onStop();
      turns.ensureTurn({ quiet: true });
      await turns.onStop();
      expect(mocks.workerChat.edit).not.toHaveBeenCalled();
      expect(mocks.details.closeEnded).not.toHaveBeenCalled();
    });
  });

  describe('the end of a turn', () => {
    it('success: the status, the answer with the mode label outside the default mode, the log, a save', async () => {
      mocks.settings.currentMode.mockReturnValue('manual');
      await started();
      vi.advanceTimersByTime(TURN_SECONDS * MS_PER_SECOND);

      await turns.finishTurn({ subtype: 'success', result: ` ${ANSWER} ` });

      expect(lastStatus()).toBe(
        i18n.t('worker.turnSummary', {
          status: i18n.t('worker.turnDone'),
          seconds: TURN_SECONDS,
          steps: 0,
          background: '',
        })
      );
      expect(mocks.workerChat.say).toHaveBeenCalledWith(`✋ manual\n${ANSWER}`);
      expect(mocks.chatLog.append).toHaveBeenCalledWith('worker', ANSWER);
      expect(mocks.pinned.scheduleUpdate).toHaveBeenCalled();
      expect(mocks.workerChat.flushOutbox).toHaveBeenCalled();
      expect(mocks.persistence.save).toHaveBeenCalled();
      expect(mocks.state.turn).toBeNull();
      expect(mocks.state.lastAnswerAt).toBe(
        new Date(NOW.getTime() + TURN_SECONDS * MS_PER_SECOND).toISOString()
      );
    });

    it('Telegram unavailable through the retries: the answer is kept for when it answers again, the turn ends as usual', async () => {
      mocks.workerChat.say.mockRejectedValueOnce(
        new TelegramApiError(
          'Telegram sendMessage: HTTP 502',
          'sendMessage',
          ATTEMPTS,
          new HttpError('HTTP 502', BAD_GATEWAY, '', ATTEMPTS)
        )
      );

      await turns.finishTurn({ subtype: 'success', result: ANSWER });

      expect(mocks.outage.hold).toHaveBeenCalledWith(ANSWER);
      expect(mocks.failures.critical).toHaveBeenCalledWith(
        expect.objectContaining({ what: 'failure.answer', service: 'Telegram' })
      );
      expect(mocks.persistence.save).toHaveBeenCalled();
      expect(mocks.state.lastAnswerAt).not.toBeNull();
    });

    it('a refusal of the answer (Telegram answered): not kept, the boundary reports it as before', async () => {
      mocks.workerChat.say.mockRejectedValueOnce(
        new TelegramApiError(
          'Telegram sendMessage: 400 Bad Request: chat not found',
          'sendMessage',
          1,
          new HttpError('HTTP 400', BAD_REQUEST, '', 1)
        )
      );

      await expect(turns.finishTurn({ subtype: 'success', result: ANSWER })).rejects.toBeInstanceOf(
        TelegramApiError
      );
      expect(mocks.outage.hold).not.toHaveBeenCalled();
    });

    it('the default mode: no label', async () => {
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.workerChat.say).toHaveBeenCalledWith(ANSWER);
    });

    it('a turn cut off by the owner\'s next message: "superseded", nothing else', async () => {
      await started();
      mocks.state.deliveredMidTurn = true;
      await turns.finishTurn({ subtype: 'error_during_execution', is_error: true });
      expect(lastStatus()).toContain(i18n.t('worker.turnSuperseded'));
      expect(mocks.workerChat.say).not.toHaveBeenCalled();
      expect(mocks.state.deliveredMidTurn).toBe(false);
    });

    it('a turn the owner stopped: the status only, the outbox and a save', async () => {
      await started();
      mocks.state.stoppedByOwner = true;
      await turns.finishTurn({ subtype: 'error_during_execution', errors: ['[ede_diagnostic]'] });
      expect(lastStatus()).toContain(i18n.t('worker.turnStoppedStatus'));
      expect(mocks.workerChat.say).not.toHaveBeenCalled();
      expect(mocks.workerChat.flushOutbox).toHaveBeenCalled();
      expect(mocks.persistence.save).toHaveBeenCalled();
    });

    it('refused by the plan limit: "⏳ Working…" goes, the limit line is the only one', async () => {
      await started();
      mocks.state.backgroundTasks.set('t1', BACKGROUND_TASK);
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.limits.limitMessage.mockReturnValue(LIMIT_TEXT);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.workerChat.call).toHaveBeenLastCalledWith('deleteMessage', {
        message_id: SENT_MESSAGE_ID,
      });
      // No "⛔ Claude limit reached in 0 s, steps: 0; in the background: 1" above the limit line
      expect(mocks.workerChat.edit).not.toHaveBeenCalled();
      expect(mocks.workerChat.say).toHaveBeenCalledTimes(1);
      expect(mocks.workerChat.say).toHaveBeenCalledWith(LIMIT_TEXT);
      expect(mocks.limits.onRefusedTurn).toHaveBeenCalledWith(`${SDK_LIMIT_TEXT} `);
    });

    it("refused by the plan limit, known only from Claude Code's text: the same line", async () => {
      await started();
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.limits.limitMessage.mockReturnValue(LIMIT_TEXT);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.workerChat.say).toHaveBeenCalledWith(LIMIT_TEXT);
      expect(mocks.workerChat.say).not.toHaveBeenCalledWith(SDK_LIMIT_TEXT);
    });

    it("the owner's task refused after its steps: it continues by itself, the line says when, with ✖️", async () => {
      const turn = turns.ensureTurn({ owner: true });
      await turn.progressSent;
      turns.onToolUse(TOOL);
      turns.onToolUse(TOOL);
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.interrupted.onRefusedTurn.mockResolvedValue(CONTINUATION);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.interrupted.onRefusedTurn).toHaveBeenCalledWith(2, {});
      expect(mocks.workerChat.call).toHaveBeenLastCalledWith('sendMessage', {
        text: CONTINUATION.text,
        reply_markup: CONTINUATION.keyboard,
      });
      expect(mocks.workerChat.say).not.toHaveBeenCalled();
      expect(mocks.chatLog.append).toHaveBeenCalledWith('worker', CONTINUATION.text);
    });

    it("a turn Claude started for a background task's result continues too: its notifications go again, the line with ✖️", async () => {
      await started();
      mocks.state.turnNotifications.push(NOTIFICATION);
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.interrupted.onRefusedTurn.mockResolvedValue(CONTINUATION);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.interrupted.onRefusedTurn).toHaveBeenCalledWith(0, {
        background: true,
        prompt: NOTIFICATION,
      });
      expect(mocks.workerChat.call).toHaveBeenLastCalledWith('sendMessage', {
        text: CONTINUATION.text,
        reply_markup: CONTINUATION.keyboard,
      });
      expect(mocks.state.turnNotifications).toEqual([]);
      // The notification is never the owner's message in the chat log
      expect(mocks.chatLog.append).not.toHaveBeenCalledWith('owner', expect.anything());
    });

    it("refused with no turn tracked (Claude Code's own turn, its synthetic refusal skipped): no ⏳, the continuation's line", async () => {
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.interrupted.onRefusedTurn.mockResolvedValue(CONTINUATION);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.interrupted.onRefusedTurn).toHaveBeenCalledWith(0, {
        background: true,
        prompt: undefined,
      });
      expect(mocks.workerChat.call).toHaveBeenCalledTimes(1);
      expect(mocks.workerChat.call).toHaveBeenCalledWith('sendMessage', {
        text: CONTINUATION.text,
        reply_markup: CONTINUATION.keyboard,
      });
    });

    it("Claude's own turn refused again in the episode: it joins the continuation, nothing in the chat (no second ✖️)", async () => {
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(false);
      mocks.interrupted.onRefusedTurn.mockResolvedValue({ text: QUEUED_LINE });

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.interrupted.onRefusedTurn).toHaveBeenCalled();
      expect(mocks.workerChat.call).not.toHaveBeenCalled();
      expect(mocks.workerChat.say).not.toHaveBeenCalled();
    });

    it('an owner\'s turn refused in an episode already begun: only "📥 Queued", no button', async () => {
      const turn = turns.ensureTurn({ owner: true });
      await turn.progressSent;
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.interrupted.onRefusedTurn.mockResolvedValue({ text: QUEUED_LINE });

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.workerChat.call).toHaveBeenLastCalledWith('sendMessage', { text: QUEUED_LINE });
    });

    it('a compaction the limit refused is not continued', async () => {
      await started();
      mocks.state.compacting = { before: null };
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.interrupted.onRefusedTurn).not.toHaveBeenCalled();
    });

    it('an owner message that joins a turn makes it the owner’s; so does one that claims a quiet turn', async () => {
      const turn = turns.ensureTurn({ quiet: true });
      expect(turn.owner).toBe(false);
      turns.claimQuietTurn();
      expect(turn.owner).toBe(true);
      mocks.state.turn = null;
      const other = turns.ensureTurn();
      turns.ensureTurn({ owner: true });
      expect(other.owner).toBe(true);
    });

    it('refused again by the same limit (a turn a background notification started): nothing in the chat', async () => {
      await started();
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(false);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(mocks.workerChat.call).toHaveBeenLastCalledWith('deleteMessage', {
        message_id: SENT_MESSAGE_ID,
      });
      expect(mocks.workerChat.say).not.toHaveBeenCalled();
      expect(mocks.limits.limitMessage).not.toHaveBeenCalled();
    });

    it('refused by the plan limit, "⏳ Working…" not deletable: it shows the short status instead', async () => {
      await started();
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.limits.onRefusedTurn.mockReturnValue(true);
      mocks.limits.limitMessage.mockReturnValue(LIMIT_TEXT);
      mocks.workerChat.call.mockResolvedValueOnce(undefined as never);

      await turns.finishTurn({ subtype: 'success', is_error: true, result: SDK_LIMIT_TEXT });

      expect(lastStatus()).toBe(i18n.t('worker.turnLimited'));
      expect(mocks.workerChat.say).toHaveBeenCalledWith(LIMIT_TEXT);
    });

    it('a turn the owner stopped under the limit is not a refusal', async () => {
      await started();
      mocks.limits.limitInForce.mockReturnValue(true);
      mocks.state.stoppedByOwner = true;

      await turns.finishTurn({ subtype: 'error_during_execution', errors: ['[ede_diagnostic]'] });

      expect(mocks.limits.onRefusedTurn).not.toHaveBeenCalled();
      expect(lastStatus()).toContain(i18n.t('worker.turnStoppedStatus'));
    });

    it('a transient API error: plain words and a retry button for the last prompt', async () => {
      mocks.state.lastPrompt = PROMPT;
      mocks.interactions.newPendingId.mockReturnValue(RETRY_ID);
      await turns.finishTurn({
        subtype: 'success',
        is_error: true,
        result: 'API Error: 529 overloaded',
      });
      expect(mocks.workerChat.call).toHaveBeenCalledWith('sendMessage', {
        text: i18n.t('chat.apiOverloaded'),
        reply_markup: {
          inline_keyboard: [[{ text: i18n.t('worker.retryButton'), callback_data: 'retry:r1' }]],
        },
      });
      expect(mocks.state.retryPrompts.get(RETRY_ID)).toEqual({ text: PROMPT, trigger: null });
    });

    it('a failure with no answer: why it is incomplete', async () => {
      await turns.finishTurn({ subtype: 'error_max_turns', is_error: true });
      expect(mocks.workerChat.say).toHaveBeenCalledWith(
        i18n.t('worker.turnIncomplete', { reason: ownerReason(i18n, 'error_max_turns') })
      );
    });

    it('a failed save after the answer is reported and said', async () => {
      mocks.persistence.save.mockRejectedValue(new Error('S3 down'));
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.failures.reported).toHaveBeenCalledWith(
        expect.objectContaining({ what: 'failure.saveContext' })
      );
      expect(mocks.workerChat.say).toHaveBeenLastCalledWith(i18n.t('worker.contextNotSaved'));
    });

    it('/compact: the context before → after instead of an answer', async () => {
      mocks.state.compacting = { before: null };
      mocks.settings.contextUsage.mockResolvedValue(AFTER_COMPACT);
      await turns.finishTurn({ subtype: 'success', result: '' });
      expect(mocks.state.compacting).toBeNull();
      expect(mocks.workerChat.say).toHaveBeenCalledTimes(1);
      expect(mocks.chatLog.append).not.toHaveBeenCalled();
    });

    it("an answer the owner just saw in a subagent's view is not posted again", async () => {
      mocks.agents.notAgainAfterView.mockReturnValue('');
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.workerChat.say).not.toHaveBeenCalled();
      expect(mocks.persistence.save).toHaveBeenCalled();
    });

    it("while a subagent is viewed, the main agent's answer is held for the switch back", async () => {
      mocks.state.viewing = VIEW;
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.state.heldAnswers).toEqual([ANSWER]);
      expect(mocks.workerChat.say).toHaveBeenCalledWith(i18n.t('worker.mainAgentAnswered'));
    });

    it('a quiet turn: no status, no answer, a save', async () => {
      turns.ensureTurn({ quiet: true });
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.workerChat.say).not.toHaveBeenCalled();
      expect(mocks.workerChat.edit).not.toHaveBeenCalled();
      expect(mocks.persistence.save).toHaveBeenCalled();
    });
  });

  describe('the voice reply', () => {
    beforeEach(() => build({ GOOGLE_TTS_API_KEY: TEST_TTS_KEY }));

    it('wanted: the spoken block queued as a reply to the text answer', async () => {
      mocks.voice.voiceMode.mockReturnValue('on');
      mocks.voice.splitVoiceBlock.mockReturnValue({ text: ANSWER, spoken: SPOKEN });
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.voiceReplies.enqueue).toHaveBeenCalledWith(SPOKEN, SENT_MESSAGE_ID);
    });

    it('no <voice> block: the speakable text of the answer', async () => {
      mocks.voice.voiceMode.mockReturnValue('on');
      mocks.voice.speakable.mockReturnValue(ANSWER);
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      expect(mocks.voiceReplies.enqueue).toHaveBeenCalledWith(ANSWER, SENT_MESSAGE_ID);
    });

    it('voice off or a failed turn: none', async () => {
      await turns.finishTurn({ subtype: 'success', result: ANSWER });
      mocks.voice.voiceMode.mockReturnValue('on');
      await turns.finishTurn({ subtype: 'error_max_turns', is_error: true, result: ANSWER });
      expect(mocks.voiceReplies.enqueue).not.toHaveBeenCalled();
    });
  });
});
