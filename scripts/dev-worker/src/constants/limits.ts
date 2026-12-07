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
  /**
   * Claude Code's text gives the reset to the minute, cut down ("resets 2:51am" for 02:51:35): a limit known only from
   * it lasts up to this much longer than the text says.
   */
  TEXT_RESET_MARGIN_SECONDS: 60,
} as const;

/**
 * The interrupted task continued after the limit (docs/DEV_WORKER.md, "Claude plan limits"): the record both lanes
 * share, the owner's messages kept meanwhile, the margins after the reset and the button that cancels it.
 */
export const LIMIT_CONTINUATION = {
  /**
   * The record in the state bucket, under fast-lane/: besides its listed keys the one prefix the fast lane may write
   * (modules/stack/fast_lane.tf); the worker may write anywhere.
   */
  KEY: 'fast-lane/limit-continuation.json',
  /** The owner's messages kept while the limit lasts (later ones get the limit line). */
  QUEUE_MAX: 20,
  /** A running worker continues the task this long after the reset (LIMIT_RESUME_MARGIN_SECONDS overrides it). */
  RESUME_MARGIN_SECONDS: 15,
  /**
   * The scheduled task a stopping worker leaves runs this long after the reset (or after the stop, when the reset has
   * passed): the stop is over by then, so dev-bot hands it to the next start.
   */
  SCHEDULE_MARGIN_SECONDS: 60,
  /** The callback kind of "✖️ Don't continue" (a fast lane button: `f|lc:<the limit's reset>`). */
  CALLBACK: 'lc',
  /** The message id dev-bot gives a due scheduled task: this prefix and the task's id. */
  SCHEDULED_MESSAGE_PREFIX: 'scheduled-',
  /** Hex characters of the token's SHA-256 a record keeps (ClaudeTokenIdentity). */
  TOKEN_HASH_CHARS: 16,
} as const;

/**
 * The plan-limit simulation (`/simlimit`, docs/DEV_WORKER.md "Testing the limit handling"): the token proxy of both
 * lanes refuses Claude Code's model requests as the real plan limit does, so the limit handling runs live without
 * spending the plan. It exists only in the template's own stack, a test tool of the platform's developers: projects on
 * the template never get it (no command, no menu entry, no state read).
 */
export const LIMIT_SIMULATION = {
  /** The template's own repository: the stack whose GITHUB_REPO is this one (any case) has the simulation. */
  TEMPLATE_REPOSITORY: 'dmitroderkach/ai-dev-bot',
  /** The chat command (`/simlimit 5h|week [minutes]`, `/simlimit off`). */
  COMMAND: 'simlimit',
  /** The worker's copy of the simulated window (read at its start). */
  WORKER_KEY: 'state/simlimit.json',
  /**
   * The fast lane's copy: its role reads only listed `state/` keys but all of `fast-lane/`, and deletes nothing there
   * (modules/stack/fast_lane.tf): `/simlimit off` writes the off state, it never deletes a copy.
   */
  FAST_LANE_KEY: 'fast-lane/simlimit.json',
  /** The fast lane's copy, once read in an invocation, is taken as current this long (a message reads it again after). */
  CACHE_MS: 10_000,
  /** The simulated window's length without a number of minutes. */
  DEFAULT_MINUTES: 3,
  /** The command's windows → the plan window (the SDK's `rateLimitType`, the API's claim). */
  WINDOWS: { '5h': 'five_hour', week: 'seven_day' },
  /** A plan window → its name in the API's `anthropic-ratelimit-unified-<name>-*` headers. */
  HEADER_WINDOWS: { five_hour: '5h', seven_day: '7d' },
} as const;
