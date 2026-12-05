/** The failure policy (plan: "Error policy"; owner's decision 2026-12-05). */
export const FAILURES = {
  /** A repeated critical failure (same what + service) within this window is folded into the first line. */
  FOLD_WINDOW_MS: 10 * 60_000,
  /** At most this many failure lines in the chat per window (an outage is a few lines, not hundreds). */
  CHAT_LINES_PER_WINDOW: 5,
  /** A best-effort call failing this many times within DEGRADED_WINDOW_MS gets one "degraded" line. */
  DEGRADED_THRESHOLD: 5,
  DEGRADED_WINDOW_MS: 10 * 60_000,
  /** The service whose failures are never reported through itself. */
  TELEGRAM_SERVICE: 'Telegram',
  /** The metric of every final failure (CloudWatch embedded metric format). */
  METRIC_NAME: 'Errors',
  METRIC_NAMESPACE: 'DevWorker',
} as const;
