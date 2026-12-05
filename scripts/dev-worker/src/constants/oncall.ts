/** On-call reports (docs/ONCALL.md) as both lanes see them: the daily workflow and how far back / how many / how often. */
export const ONCALL = {
  /** The project's daily on-call workflow (its runs carry the reports). */
  WORKFLOW: 'e2e-manual.yml',
  /** Reports younger than this are new to a lane. */
  MAX_AGE_MS: 48 * 3600 * 1000,
  /** At most this many (the newest) unseen reports go into one note; older ones stay in their run artifacts. */
  REPORTS_MAX: 3,
  /** A lane looks for new reports at most this often. */
  CHECK_INTERVAL_MS: 60_000,
  /** Runs asked for per look (the API's newest first). */
  RUNS_PER_PAGE: 10,
  /** Jobs read per run to tell whether its report reached the chat. */
  JOBS_PER_PAGE: 50,
  /** The steps of the on-call job that post to the chat: the report, or the notice that the on-call itself failed. */
  CHAT_STEPS: ['Send to Telegram', 'Report on-call failure'],
} as const;
