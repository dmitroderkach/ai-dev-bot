/** The weekly Claude Code update job (claude-code-update.yml): versions, the PR, the merge request. */
export const CLAUDE_UPDATE = {
  /** How long the PR's checks may take, and how often they are looked at. */
  CHECKS_TIMEOUT_MS: 45 * 60_000,
  CHECKS_POLL_MS: 30_000,
  /** Same rule as dev-ops checks_of: a skipped job decided it has nothing to run. */
  CHECK_OK: ['success', 'neutral', 'skipped'] as readonly string[],
  MS_PER_MINUTE: 60_000,
  /** The pinned packages: the Agent SDK of the dev worker, Claude Code of the agent run. */
  SDK_PACKAGE: '@anthropic-ai/claude-agent-sdk',
  CLI_PACKAGE: '@anthropic-ai/claude-code',
  /** Where the pins live (repository paths): the worker's package files, the agent run (the bump edits both). */
  WORKER_DIR: 'scripts/dev-worker',
  WORKER_PACKAGE_JSON: 'scripts/dev-worker/package.json',
  WORKER_PACKAGE_LOCK: 'scripts/dev-worker/package-lock.json',
  CLI_PIN_FILE: '.github/actions/agent-run/action.yml',
  /** The update PR's branch: this prefix and the Claude Code version. */
  BRANCH_PREFIX: 'deps/claude-code-',
  /** The commit author of the template without a stack (UPDATE_PR_AUTHOR overrides it). */
  DEFAULT_AUTHOR: 'ai-dev-bot-update',
  /** Open PRs read per look for superseded update PRs. */
  OPEN_PULLS_PER_PAGE: 100,
  /** GitHub's answer for a branch that does not exist. */
  NOT_FOUND: 404,
} as const;
