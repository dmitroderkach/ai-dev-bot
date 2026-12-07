/** On-call reports (docs/ONCALL.md) as both lanes see them: the daily workflow and how far back / how many / how often. */
export const ONCALL = {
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
  /**
   * The steps of an on-call run that post to the chat: the template's agent run (`.github/workflows/agent-run.yml`,
   * which the project's on-call workflow calls) "Send the report" and "Report on-call failure" (a test reads the
   * workflow), and "Send to Telegram" of an older project's own on-call workflow.
   */
  CHAT_STEPS: ['Send the report', 'Send to Telegram', 'Report on-call failure'],
  /** The run's artifact with the report (report.txt, message.txt, the project's public files; never the transcript). */
  ARTIFACT: 'oncall',
} as const;
