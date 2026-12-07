import type { TextKey } from '../i18n/catalogues';

/** Claude's plan limits: the windows the SDK reports and how the chat names them. */
export const CLAUDE_LIMITS = {
  /** Plan rate-limit window names as the owner reads them (keys of the `worker` catalogue section). */
  NAMES: {
    five_hour: 'worker.limitFiveHour',
    seven_day: 'worker.limitWeekly',
    seven_day_opus: 'worker.limitWeeklyOpus',
    seven_day_sonnet: 'worker.limitWeeklySonnet',
    seven_day_overage_included: 'worker.limitWeekly',
    overage: 'worker.limitOverage',
  } as const satisfies Record<string, TextKey>,
  /**
   * The window a refusal text names ("You've hit your 5-hour limit · resets 1am (UTC)"), lower case → the SDK's
   * `rateLimitType`. Claude Code's own names: "5-hour" (older: "session"), "weekly", "Opus", "Sonnet", "Fable".
   */
  TEXT_WINDOWS: {
    '5-hour': 'five_hour',
    session: 'five_hour',
    weekly: 'seven_day',
    opus: 'seven_day_opus',
    sonnet: 'seven_day_sonnet',
    fable: 'seven_day_overage_included',
  } as Readonly<Record<string, string>>,
  /** A reset the text gives without a zone is in Claude Code's own zone: the worker's and the Lambda's is UTC. */
  TEXT_DEFAULT_ZONE: 'UTC',
  /** A reset with a date ("Dec 8, 1am") that reads as more than this far back is next year's. */
  PAST_TOLERANCE_MS: 24 * 60 * 60 * 1000,
} as const;
