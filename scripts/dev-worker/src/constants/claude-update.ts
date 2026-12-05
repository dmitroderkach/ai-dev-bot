/** The Claude Code update job's merge request (ClaudeUpdateMergeRequest). */
export const CLAUDE_UPDATE = {
  /** How long the PR's checks may take, and how often they are looked at. */
  CHECKS_TIMEOUT_MS: 45 * 60_000,
  CHECKS_POLL_MS: 30_000,
  /** Same rule as dev-ops checks_of: a skipped job decided it has nothing to run. */
  CHECK_OK: ['success', 'neutral', 'skipped'] as readonly string[],
  MS_PER_MINUTE: 60_000,
} as const;
