import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { HttpError } from '../../../../errors/HttpError';
import { TelegramApiError } from '../../../../errors/TelegramApiError';
import { Translator } from '../../../../i18n/Translator';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { IncomingMessage } from '../../../../types/chat';
import type { ContextUsage } from '../../../../types/settings';
import { FastLaneSession } from '../FastLaneSession';
import type { RefusalAnswer } from '../LimitGate';
import { bindSessionMocks, type SessionMocks } from './__mocks__/FastLaneSession.mock';

const BEFORE: ContextUsage = { percentage: 40, totalTokens: 80_000 };
const AFTER: ContextUsage = { percentage: 5, totalTokens: 10_000 };
const MS_PER_SECOND = 1000;
/** Monday 2026-12-07, 00:11 UTC (01:11 in Warsaw, the owner's default zone). */
const NOW = Date.parse('2026-12-07T00:11:00Z');
/** Claude Code's refusal texts while the limit lasts (its own zone: UTC). */
const FIVE_HOUR_TEXT = "You've hit your 5-hour limit · resets 1am (UTC)";
const WEEKLY_TEXT = "You've hit your weekly limit · resets Dec 10, 7am (UTC)";
/** The weekly reset the rate-limit event gives: Thursday 2026-12-10 07:00 UTC (08:00 in Warsaw). */
const WEEKLY_RESET = Date.parse('2026-12-10T07:00:00Z') / MS_PER_SECOND;
const FIVE_HOUR_LINE_EN =
  '⛔ Claude limit reached (5-hour), resets Mon 02:00 (in 49m). Write after that; the bot commands (/context, /background, /mode …) work now too.';
const FIVE_HOUR_LINE_UK =
  '⛔ Ліміт Claude вичерпано (5-годинний), скинеться пн 02:00 (через 49m). Напиши після цього; команди бота (/context, /background, /mode …) працюють і зараз.';
const WEEKLY_LINE_EN =
  '⛔ Claude limit reached (weekly), resets Thu 08:00 (in 78h49m). Write after that; the bot commands (/context, /background, /mode …) work now too.';
const ANSWER = 'The build is green.';
/** The owner's message of a refused turn, and the answers LimitGate gives for it. */
const OWNER_MESSAGE: IncomingMessage = { text: 'test', date: 1, message_id: 7 };
const VOICE_MESSAGE: IncomingMessage = { attachments: [{ kind: 'voice', file_id: 'v1' }] };
const CONTINUATION: RefusalAnswer = {
  text: '⛔ Claude limit reached … ⏯ Your request goes to Claude by itself after the reset',
  keyboard: { inline_keyboard: [[{ text: "✖️ Don't continue", callback_data: 'f|lc:1' }]] },
};
const QUEUED_LINE = '📥 Queued: it goes to Claude at 01:01.';
const BAD_GATEWAY = 502;
const BAD_REQUEST = 400;
const ATTEMPTS = 3;

/** A live session stub: the stream given and its context usage figures, one per call. */
function liveSession(messages: unknown[], usage: ContextUsage[]): Query {
  const stream = (async function* () {
    for (const message of messages) yield message;
  })();
  return Object.assign(stream, { getContextUsage: async () => usage.shift() }) as unknown as Query;
}

describe('FastLaneSession', () => {
  let mocks: SessionMocks;
  let session: FastLaneSession;
  let translator: Translator;

  beforeEach(() => {
    const container = createTestContainer();
    mocks = bindSessionMocks(container);
    session = container.get(FastLaneSession);
    translator = container.get(Translator);
  });

  it('a resumed session gets the prompt and the tools of this version, not the recorded ones', () => {
    const { systemPrompt } = session.queryOptions({
      environment: {},
      resumeId: 'saved-session',
      model: 'sonnet',
      effort: null,
    });
    expect(systemPrompt).toMatchObject({ type: 'custom', snapshot: false });
  });

  describe('a new model', () => {
    const OLD_MODEL = 'sonnet';
    const NEW_MODEL = 'claude-opus-5-5';
    const settingsWith = (model: string) => ({ model, effort: null });
    let setModel: Mock<(model?: string) => Promise<void>>;

    beforeEach(() => {
      mocks.state.settings = { ...mocks.state.settings, model: OLD_MODEL };
      setModel = vi.fn<(model?: string) => Promise<void>>().mockResolvedValue(undefined);
      session['session'] = Object.assign(liveSession([], []), {
        setModel,
        applyFlagSettings: async () => undefined,
      });
      session['sessionAlive'] = true;
    });

    it('goes to the live session, then into the settings', async () => {
      expect(await session.applyFastLane(settingsWith(NEW_MODEL))).toBe(true);
      expect(setModel).toHaveBeenCalledWith(NEW_MODEL);
      expect(mocks.state.settings.model).toBe(NEW_MODEL);
    });

    it('the live session refused: said, and the settings keep the model that answers', async () => {
      setModel.mockRejectedValue(new Error(`Model '${NEW_MODEL}' not found`));
      expect(await session.applyFastLane(settingsWith(NEW_MODEL))).toBe(false);
      expect(mocks.state.settings.model).toBe(OLD_MODEL);
      expect(mocks.chat.say).toHaveBeenCalledWith(expect.stringContaining(NEW_MODEL));
    });

    it('an ended session is not asked: the next one starts with it', async () => {
      session['sessionAlive'] = false;
      expect(await session.applyFastLane(settingsWith(NEW_MODEL))).toBe(true);
      expect(setModel).not.toHaveBeenCalled();
      expect(mocks.state.settings.model).toBe(NEW_MODEL);
    });
  });

  it('has nothing to compact without a live session', async () => {
    expect(await session.compactOwn('keep it')).toBe('no session');
    expect(mocks.chat.say).toHaveBeenLastCalledWith(expect.stringMatching(/no live session now/));
  });

  it('does not compact while a turn runs', async () => {
    session['session'] = liveSession([], []);
    session['sessionAlive'] = true;
    mocks.state.turnActive = true;
    expect(await session.compactOwn('')).toBe('busy');
    expect(mocks.chat.say).toHaveBeenLastCalledWith(expect.stringMatching(/is answering now/));
  });

  it("compacts its own live session: '/compact' sent by the handler, one line back", async () => {
    const usage = [BEFORE, AFTER];
    session['session'] = liveSession([], usage);
    session['sessionAlive'] = true;
    expect(await session.compactOwn('  keep the PR list ')).toBe('started');
    const input = session['inputQueue'];
    expect(input.at(-1)?.message.content).toBe('/compact keep the PR list');

    // Its result is reported in one line instead of a model answer, and the lane is free again
    session['session'] = liveSession([{ type: 'result', subtype: 'success', result: '' }], usage);
    await session['consume']();
    expect(mocks.chat.say).toHaveBeenLastCalledWith(
      '🗜 Fast lane: Context compacted: 40% (80k) → 5% (10k)'
    );
    expect(mocks.state.turnActive).toBe(false);
    expect(mocks.state.compacting).toBeNull();
  });

  describe('an answer Telegram does not take', () => {
    beforeEach(() => {
      mocks.voice.splitVoiceBlock.mockImplementation((text) => ({ text, spoken: null }));
    });

    it('Telegram unavailable through the retries: the answer is kept for when it answers again, the session goes on', async () => {
      mocks.chat.say.mockRejectedValueOnce(
        new TelegramApiError(
          'Telegram sendMessage: HTTP 502',
          'sendMessage',
          ATTEMPTS,
          new HttpError('HTTP 502', BAD_GATEWAY, '', ATTEMPTS)
        )
      );
      session['session'] = liveSession(
        [{ type: 'result', subtype: 'success', result: ANSWER }],
        []
      );
      await expect(session['consume']()).resolves.toBeUndefined();
      expect(mocks.outage.hold).toHaveBeenCalledWith(ANSWER);
      expect(mocks.failures.critical).toHaveBeenCalledWith(
        expect.objectContaining({ what: 'failure.answer', service: 'Telegram' })
      );
    });

    it('a refusal (Telegram answered): not kept, it fails as before', async () => {
      mocks.chat.say.mockRejectedValueOnce(
        new TelegramApiError(
          'Telegram sendMessage: 400 Bad Request: chat not found',
          'sendMessage',
          1,
          new HttpError('HTTP 400', BAD_REQUEST, '', 1)
        )
      );
      session['session'] = liveSession(
        [{ type: 'result', subtype: 'success', result: ANSWER }],
        []
      );
      await expect(session['consume']()).rejects.toBeInstanceOf(TelegramApiError);
      expect(mocks.outage.hold).not.toHaveBeenCalled();
    });
  });

  describe('a turn the plan limit refused', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: NOW });
      mocks.voice.splitVoiceBlock.mockImplementation((text) => ({ text, spoken: null }));
    });

    afterEach(useRealTimers);

    /** The session streams `messages`; the answer the chat got. */
    async function answerOf(messages: unknown[]): Promise<unknown> {
      session['session'] = liveSession(messages, []);
      await session['consume']();
      return mocks.chat.say.mock.calls.at(-1)?.[0];
    }

    it("the 5-hour limit, known only from Claude Code's text: the limit line, not the SDK's English", async () => {
      expect(
        await answerOf([
          { type: 'result', subtype: 'success', is_error: true, result: FIVE_HOUR_TEXT },
        ])
      ).toBe(FIVE_HOUR_LINE_EN);
    });

    it('in the chat language', async () => {
      translator.setLanguage('uk');
      expect(
        await answerOf([
          { type: 'result', subtype: 'success', is_error: true, result: FIVE_HOUR_TEXT },
        ])
      ).toBe(FIVE_HOUR_LINE_UK);
    });

    it("the weekly limit: the rate-limit event's window and reset", async () => {
      expect(
        await answerOf([
          {
            type: 'rate_limit_event',
            rate_limit_info: {
              status: 'rejected',
              rateLimitType: 'seven_day',
              resetsAt: WEEKLY_RESET,
            },
          },
          { type: 'result', subtype: 'success', is_error: true, result: WEEKLY_TEXT },
        ])
      ).toBe(WEEKLY_LINE_EN);
    });

    it("the refusal's synthetic message gives the exact reset; the lane keeps the limit until a turn passes", async () => {
      const exact = WEEKLY_RESET + 35;
      await answerOf([
        {
          type: 'assistant',
          message: { model: '<synthetic>', content: [{ type: 'text', text: WEEKLY_TEXT }] },
          error: 'rate_limit',
          api_error: 'usage_limit_reached',
          api_error_params: {
            rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: exact },
          },
        },
        { type: 'result', subtype: 'success', is_error: true, result: WEEKLY_TEXT },
      ]);
      expect(mocks.state.claudeLimit).toEqual({ type: 'seven_day', resetsAt: exact });

      await answerOf([{ type: 'result', subtype: 'success', result: ANSWER }]);
      expect(mocks.state.claudeLimit).toBeNull();
    });

    it('a limit known only from the text: kept as approximate (its margin applies)', async () => {
      await answerOf([
        { type: 'result', subtype: 'success', is_error: true, result: FIVE_HOUR_TEXT },
      ]);
      expect(mocks.state.claudeLimit).toMatchObject({ type: 'five_hour', approximate: true });
    });

    it('an answer that only quotes the text is no refusal; the next turn starts with no limit', async () => {
      const quoted = `Claude Code says "${FIVE_HOUR_TEXT}" when the plan is used up.`;
      expect(await answerOf([{ type: 'result', subtype: 'success', result: quoted }])).toBe(quoted);
      expect(
        await answerOf([
          { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } },
          { type: 'result', subtype: 'success', result: ANSWER },
          { type: 'result', subtype: 'error_during_execution', is_error: true, result: ANSWER },
        ])
      ).toBe(ANSWER);
    });

    it("the turn's owner messages begin the continuation: the limit line with ✖️ is the one answer", async () => {
      mocks.state.turnMessages.push({ uuid: 'u1', message: OWNER_MESSAGE });
      mocks.limitGate.onRefusedTurn.mockResolvedValue(CONTINUATION);
      mocks.chat.call.mockResolvedValue({ message_id: 1 });

      await answerOf([
        { type: 'result', subtype: 'success', is_error: true, result: FIVE_HOUR_TEXT },
      ]);

      expect(mocks.limitGate.onRefusedTurn).toHaveBeenCalledWith(mocks.state.claudeLimit, [
        OWNER_MESSAGE,
      ]);
      expect(mocks.chat.call).toHaveBeenCalledExactlyOnceWith('sendMessage', {
        text: CONTINUATION.text,
        reply_markup: CONTINUATION.keyboard,
      });
      expect(mocks.chat.say).not.toHaveBeenCalled();
      expect(mocks.state.turnMessages).toEqual([]);
    });

    it('one already waits: only "📥 Queued"; nothing to continue: the plain limit line', async () => {
      mocks.state.turnMessages.push({ uuid: 'u1', message: OWNER_MESSAGE });
      mocks.limitGate.onRefusedTurn.mockResolvedValue({ text: QUEUED_LINE });
      expect(
        await answerOf([
          { type: 'result', subtype: 'success', is_error: true, result: FIVE_HOUR_TEXT },
        ])
      ).toBe(QUEUED_LINE);

      mocks.limitGate.onRefusedTurn.mockResolvedValue(null);
      expect(
        await answerOf([
          { type: 'result', subtype: 'success', is_error: true, result: FIVE_HOUR_TEXT },
        ])
      ).toBe(FIVE_HOUR_LINE_EN);
      expect(mocks.chat.say).toHaveBeenCalledTimes(2);
    });
  });

  describe("the owner's messages and the answers that cover them", () => {
    beforeEach(() => {
      mocks.voice.voiceMode.mockReturnValue('auto');
      mocks.voice.splitVoiceBlock.mockImplementation((text) => ({ text, spoken: text }));
      mocks.chat.say.mockResolvedValue({ message_id: 1 });
      mocks.state.turnActive = true;
    });

    /** The uuid of the n-th prompt sent. */
    const uuid = (n: number): string => String(session['inputQueue'][n].uuid);
    /** A turn ends with `text`, having read the prompts `read`. */
    async function answer(text: string, ...read: number[]): Promise<void> {
      const result = { type: 'result', subtype: 'success', result: text };
      session['session'] = liveSession([{ ...result, user_message_uuids: read.map(uuid) }], []);
      await session['consume']();
    }
    const spoken = (): string[] => mocks.voiceReplies.enqueue.mock.calls.map(([text]) => text);

    it('two voice messages answered separately: two voices, the lane busy until the second answer', async () => {
      session.sendOwner('first', [VOICE_MESSAGE]);
      session.sendOwner('second', [VOICE_MESSAGE], 'next');
      await answer('one', 0);
      expect(mocks.state.turnActive).toBe(true);
      expect(mocks.state.turnMessages).toHaveLength(1);
      expect(mocks.typing.start).toHaveBeenCalled();
      await answer('two', 1);
      expect(mocks.state.turnActive).toBe(false);
      expect(spoken()).toEqual(['one', 'two']);
    });

    it('one answer for both: one voice; a text message after a voice one stays silent', async () => {
      session.sendOwner('first', [VOICE_MESSAGE]);
      session.sendOwner('second', [OWNER_MESSAGE], 'next');
      await answer('both', 0, 1);
      session.sendOwner('third', [VOICE_MESSAGE]);
      session.sendOwner('fourth', [OWNER_MESSAGE], 'next');
      await answer('three', 2);
      await answer('four', 3);
      expect(spoken()).toEqual(['both', 'three']);
    });

    it('a queued message handed over in its own turn: the worker answers it, no "handed over" text', async () => {
      session.sendOwner('first', [OWNER_MESSAGE]);
      session.sendOwner('second', [OWNER_MESSAGE], 'next');
      await answer('one', 0);
      mocks.state.turnHandovers.handedOver = 1;
      await answer('handed over', 1);
      expect(mocks.chat.say).toHaveBeenCalledExactlyOnceWith('one');
    });

    it('a result that names no message ends every one of them', async () => {
      session.sendOwner('first', [VOICE_MESSAGE]);
      session['session'] = liveSession([{ type: 'result', subtype: 'success', result: 'one' }], []);
      await session['consume']();
      expect(mocks.state.turnActive).toBe(false);
      expect(mocks.state.turnMessages).toEqual([]);
      expect(spoken()).toEqual(['one']);
    });
  });

  it('says it in the chat language', async () => {
    translator.setLanguage('uk');
    expect(await session.compactOwn('')).toBe('no session');
    expect(mocks.chat.say).toHaveBeenLastCalledWith(
      '🗜 Лямбда: живої сесії зараз немає, стискати нічого; наступна почнеться зі збереженої'
    );
  });
});
