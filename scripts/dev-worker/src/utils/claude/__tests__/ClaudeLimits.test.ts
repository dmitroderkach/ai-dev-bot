import { describe, expect, it } from 'vitest';
import {
  effectiveReset,
  LIMIT_TEXT_RE,
  mergeLimits,
  parseLimitText,
  syntheticLimitInfo,
  untilText,
  type ClaudeLimit,
} from '../ClaudeLimits';

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
/** Monday 2026-12-07, 00:11 UTC (01:11 in Warsaw). */
const NOW = Date.parse('2026-12-07T00:11:00Z');
const NOW_SECONDS = NOW / MS_PER_SECOND;
const FORTY_MINUTES = 40;
const seconds = (iso: string): number => Date.parse(iso) / MS_PER_SECOND;

describe('ClaudeLimits', () => {
  describe('LIMIT_TEXT_RE', () => {
    it("Claude Code's refusal texts of the plan limit, old and new", () => {
      expect(LIMIT_TEXT_RE.test('Claude AI usage limit reached|1700000000')).toBe(true);
      expect(LIMIT_TEXT_RE.test("You've hit your limit · resets 7pm (UTC)")).toBe(true);
      expect(LIMIT_TEXT_RE.test("You've hit your 5-hour limit · resets 1am (UTC)")).toBe(true);
      expect(LIMIT_TEXT_RE.test("You've hit your weekly limit")).toBe(true);
      expect(LIMIT_TEXT_RE.test('All good')).toBe(false);
    });
  });

  describe('untilText', () => {
    it('hours and minutes, minutes only, never negative', () => {
      expect(untilText(NOW_SECONDS + (2 * 60 + 15) * 60, NOW)).toBe('2h15m');
      expect(untilText(NOW_SECONDS + FORTY_MINUTES * 60, NOW)).toBe(`${FORTY_MINUTES}m`);
      expect(untilText(NOW_SECONDS - MS_PER_MINUTE, NOW)).toBe('0m');
    });
  });

  describe('parseLimitText', () => {
    it('the 5-hour limit: a time alone is the next one (today at 01:00 UTC)', () => {
      expect(parseLimitText("You've hit your 5-hour limit · resets 1am (UTC)", NOW)).toEqual({
        type: 'five_hour',
        resetsAt: seconds('2026-12-07T01:00:00Z'),
        approximate: true,
      });
    });

    it("a time already past today is tomorrow's; minutes are read", () => {
      expect(parseLimitText("You've hit your 5-hour limit · resets 12:05am (UTC)", NOW)).toEqual({
        type: 'five_hour',
        resetsAt: seconds('2026-12-08T00:05:00Z'),
        approximate: true,
      });
      expect(parseLimitText("You've hit your session limit · resets 3:30pm", NOW)).toEqual({
        type: 'five_hour',
        resetsAt: seconds('2026-12-07T15:30:00Z'),
        approximate: true,
      });
    });

    it('the weekly limit: a date and a time, in the zone the text names', () => {
      expect(
        parseLimitText("You've hit your weekly limit · resets Dec 10, 9am (Europe/Warsaw)", NOW)
      ).toEqual({
        type: 'seven_day',
        resetsAt: seconds('2026-12-10T08:00:00Z'),
        approximate: true,
      });
      expect(
        parseLimitText("You've hit your weekly limit · resets Dec 10 at 9:30 PM (UTC)", NOW)
      ).toEqual({
        type: 'seven_day',
        resetsAt: seconds('2026-12-10T21:30:00Z'),
        approximate: true,
      });
    });

    it("a date that reads as long past is next year's; a year given is kept", () => {
      expect(parseLimitText("You've hit your weekly limit · resets Jan 2, 1am (UTC)", NOW)).toEqual(
        { type: 'seven_day', resetsAt: seconds('2027-01-02T01:00:00Z'), approximate: true }
      );
      expect(
        parseLimitText("You've hit your weekly limit · resets Jan 2, 2028, 1am (UTC)", NOW)
      ).toEqual({
        type: 'seven_day',
        resetsAt: seconds('2028-01-02T01:00:00Z'),
        approximate: true,
      });
    });

    it("the model windows by Claude Code's names", () => {
      const type = (name: string) => parseLimitText(`You've hit your ${name} limit`, NOW)?.type;
      expect(type('Opus')).toBe('seven_day_opus');
      expect(type('Sonnet')).toBe('seven_day_sonnet');
      expect(type('Fable')).toBe('seven_day_overage_included');
    });

    it('no window named, or one not known: no window; no reset: none', () => {
      expect(parseLimitText("You've hit your limit · resets 7pm (UTC)", NOW)).toEqual({
        type: null,
        resetsAt: seconds('2026-12-07T19:00:00Z'),
        approximate: true,
      });
      expect(parseLimitText("You've hit your monthly spend limit", NOW)).toEqual({
        type: null,
        resetsAt: null,
      });
    });

    it('an unknown zone is read as UTC; an unknown month leaves the reset unknown', () => {
      expect(parseLimitText("You've hit your 5-hour limit · resets 1am (Mars/Base)", NOW)).toEqual({
        type: 'five_hour',
        resetsAt: seconds('2026-12-07T01:00:00Z'),
        approximate: true,
      });
      expect(parseLimitText("You've hit your weekly limit · resets Foo 3, 1am", NOW)).toEqual({
        type: 'seven_day',
        resetsAt: null,
      });
    });

    it('the older wording: the reset as unix seconds', () => {
      expect(parseLimitText('Claude AI usage limit reached|1765000000', NOW)).toEqual({
        type: null,
        resetsAt: 1765000000,
      });
    });

    it('any other text: not a limit', () => {
      expect(parseLimitText('All done: the build is green.', NOW)).toBeNull();
    });
  });

  describe('mergeLimits', () => {
    const event: ClaudeLimit = { type: 'five_hour', resetsAt: null };
    const text: ClaudeLimit = { type: 'seven_day', resetsAt: NOW_SECONDS };

    it("the event's fields first, the text's for what it lacks", () => {
      expect(mergeLimits(event, text)).toEqual({ type: 'five_hour', resetsAt: NOW_SECONDS });
      expect(mergeLimits(null, text)).toEqual(text);
      expect(mergeLimits(undefined, null)).toEqual({ type: null, resetsAt: null });
    });

    it("an exact reset replaces the text's approximate one; the text's keeps its mark", () => {
      const fromText: ClaudeLimit = { ...text, approximate: true };
      expect(mergeLimits(event, fromText)).toEqual({
        type: 'five_hour',
        resetsAt: NOW_SECONDS,
        approximate: true,
      });
      expect(mergeLimits({ type: 'five_hour', resetsAt: NOW_SECONDS + 1 }, fromText)).toEqual({
        type: 'five_hour',
        resetsAt: NOW_SECONDS + 1,
      });
    });
  });

  describe('a reset read from the text (cut down to the minute)', () => {
    const TEXT_MARGIN = 60;

    it('lasts the margin longer than the text says; an exact one does not', () => {
      expect(effectiveReset({ type: null, resetsAt: NOW_SECONDS, approximate: true })).toBe(
        NOW_SECONDS + TEXT_MARGIN
      );
      expect(effectiveReset({ type: null, resetsAt: NOW_SECONDS })).toBe(NOW_SECONDS);
      expect(effectiveReset({ type: null, resetsAt: null })).toBeNull();
      expect(effectiveReset(null)).toBeNull();
    });

    it("within the minute after the text's time the reset is still today's, not tomorrow's", () => {
      const justAfter = Date.parse('2026-12-07T02:51:35Z');
      expect(
        parseLimitText("You've hit your 5-hour limit · resets 2:51am (UTC)", justAfter)
      ).toEqual({
        type: 'five_hour',
        resetsAt: seconds('2026-12-07T02:51:00Z'),
        approximate: true,
      });
    });
  });

  describe('syntheticLimitInfo', () => {
    /** Claude Code's synthetic message of a request the plan refused (seen with the SDK 0.3.332, 2026-12-07). */
    const REFUSAL = {
      type: 'assistant',
      message: {
        model: '<synthetic>',
        content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 2:51am (UTC)" }],
      },
      error: 'rate_limit',
      api_error: 'usage_limit_reached',
      api_error_params: {
        rate_limit_info: { status: 'rejected', resetsAt: NOW_SECONDS, rateLimitType: 'five_hour' },
      },
    };

    it('the exact reset and window of the refusal', () => {
      expect(syntheticLimitInfo(REFUSAL)).toEqual({
        status: 'rejected',
        resetsAt: NOW_SECONDS,
        rateLimitType: 'five_hour',
      });
    });

    it('without its rate_limit_info: still a refusal (the text says the rest)', () => {
      expect(syntheticLimitInfo({ ...REFUSAL, api_error_params: null })).toEqual({
        status: 'rejected',
      });
    });

    it("the model's answer, another API error, the organisation's 429: none", () => {
      expect(
        syntheticLimitInfo({ type: 'assistant', message: { model: 'claude-opus' } })
      ).toBeNull();
      expect(syntheticLimitInfo({ type: 'assistant', error: 'server_error' })).toBeNull();
      expect(syntheticLimitInfo({ type: 'assistant', error: 'rate_limit' })).toBeNull();
      expect(syntheticLimitInfo({ ...REFUSAL, type: 'result' })).toBeNull();
    });
  });
});
