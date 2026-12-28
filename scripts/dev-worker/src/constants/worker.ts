/** The long-running worker (docs/DEV_WORKER.md): its timings, state keys and limits. */
export const WORKER = {
  /** Exit code of a failure the worker has already reported in the chat (dev-bot does not report it again). */
  REPORTED_EXIT_CODE: 10,
  /** SQS long poll per receive: short enough to notice SIGTERM / idle quickly. */
  RECEIVE_WAIT_SECONDS: 10,
  PROGRESS_EDIT_INTERVAL_MS: 4000,
  /** SIGTERM from ECS leaves stopTimeout (120 s) to save; Claude gets this long to stop its turn first. */
  CLAUDE_STOP_GRACE_MS: 10_000,
  /** How often the idle limit is checked (LIMITS_CHECK_MS overrides it: the integration tests shorten it). */
  LIMITS_CHECK_MS: 10_000,
  /** The worker stops after this long without activity (IDLE_TIMEOUT_SECONDS overrides it). */
  IDLE_TIMEOUT_SECONDS: 600,
  /**
   * A server billed by the started hour (the Hetzner backend, BILLED_SINCE): a stopped worker's server is kept, asleep,
   * until this long before the end of the hour already billed (modules/stack/lambda/hetzner_host.py PARK_LEAD_SECONDS,
   * the same constant; docs/DEV_WORKER.md, "Parked on its server").
   */
  BILLING_HOUR_SECONDS: 3600,
  PARK_LEAD_SECONDS: 360,
  /** A Claude session that ends unexpectedly is restarted (resumed) at most this many times per run. */
  MAX_SESSION_RESTARTS: 3,
  /** The progress record is written this long after a change (debounced; PROGRESS_DEBOUNCE_MS overrides it in the integration tests). */
  PROGRESS_DEBOUNCE_MS: 2000,
  /** Saves while a turn runs, so a crash in a long turn loses at most this much of it (PERIODIC_SAVE_MS overrides it in the integration tests). */
  PERIODIC_SAVE_MS: 5 * 60 * 1000,
  /** `/plans` lists this many of the newest plans; the system prompt lists up to PLANS_PROMPT_MAX. */
  PLANS_LIST_MAX: 10,
  PLANS_PROMPT_MAX: 30,
  /** Recent tool calls kept (the command / prompt of a background task). */
  TOOL_CALLS_KEPT: 300,
  /** Attempts at a workspace archive with no file changing while tar reads it, and the pause between them. */
  WORKSPACE_ARCHIVE_ATTEMPTS: 2,
  WORKSPACE_ARCHIVE_RETRY_MS: 5000,
  /**
   * A restore download from the state bucket (`aws s3 sync` / `cp`) that fails is tried once more after this pause (a
   * start failed on a transient sync error, 2026-12-09; the next start restored fine).
   */
  RESTORE_ATTEMPTS: 2,
  RESTORE_RETRY_MS: 3000,
  /**
   * `aws s3 sync`'s exit code when it skipped files (gone or unreadable meanwhile) and transferred all the others: a
   * restore logs the skipped paths (at most RESTORE_SKIPPED_SHOWN lines) and goes on.
   */
  AWS_S3_SKIPPED_EXIT_CODE: 2,
  RESTORE_SKIPPED_SHOWN: 20,
  /** A voice reply on its way is sent before the stop (at most this long). */
  STOP_VOICE_WAIT_MS: 20_000,
  /** Bounded waits of the last writes before the process exits. */
  STOP_WRITE_WAIT_MS: 5000,
  STARTING_RECORD_WAIT_MS: 10_000,
  /** The output of a shell command (git, tar, aws, gh) is read up to this size. */
  SHELL_MAX_BUFFER: 64 * 1024 * 1024,
  /** A token request to the broker waits at most this long for github-app-token. */
  GITHUB_TOKEN_TIMEOUT_MS: 30_000,
  /** Usage steps of a plan window that get a (silent) warning in the chat. */
  LIMIT_WARNING_STEPS: [0.8, 0.9],
  /** `/agents`: a subagent's text is sent in parts of this size (its steps too where they come as plain text). */
  AGENT_TEXT_MAX: 3500,
  /**
   * `/agents`: messages with a subagent's steps that still wait for a result, at most: in the oldest one beyond it the
   * steps count as having none.
   */
  AGENT_OPEN_MESSAGES_MAX: 20,
  /**
   * `/agents`: a subagent shown from its history replays its brief and at most this many of its last messages, packed
   * into as few chat messages as fit (one Telegram message per history entry hit its flood control, 2026-12-07).
   */
  AGENT_REPLAY_ENTRIES: 10,
  /**
   * The replay's messages at most (a brief needing more goes as a file), sent this far apart: Telegram's flood control
   * answered after about 18 s of messages in a row (2026-12-07).
   */
  AGENT_REPLAY_MESSAGES_MAX: 8,
  AGENT_REPLAY_SPACING_MS: 1000,
  /** The file name of a brief too long for the replay's messages. */
  AGENT_BRIEF_FILE: 'brief.txt',
  /** A shown subagent's new messages go to the chat at most once per this interval (coalesced, the newest). */
  AGENT_MIRROR_INTERVAL_MS: 3000,
  /** A finished subagent's view ends this long after its notification (its last streamed lines are sent first). */
  AGENT_VIEW_END_DELAY_MS: 1000,
  /** What the owner saw of a subagent that finished in view is not repeated by the main agent for this long. */
  FINISHED_IN_VIEW_MS: 15 * 60 * 1000,
  /** On-call reports (docs/ONCALL.md; the shared settings: constants/oncall.ts). Run ids remembered as handled (reported or checked), newest last. */
  ONCALL_HANDLED_MAX: 50,
  ONCALL_MESSAGE_MAX_CHARS: 6000,
  /** Lengths of error texts shown in the chat. */
  ERROR_SHORT: 300,
  ERROR_MEDIUM: 500,
  ERROR_LONG: 1000,
  ERROR_FULL: 1500,
  /** Claude Code's stderr lines logged up to this length. */
  STDERR_MAX: 2000,
} as const;

/** The worker's objects in the state bucket. */
export const WORKER_KEYS = {
  META: 'state/meta.json',
  WORKSPACE: 'state/workspace.tar.gz',
  /** { lastAnswerAt, turnActive, stopping } for dev-bot's idle watchdog. */
  ACTIVITY: 'state/activity.json',
  /** What the worker is doing now, for the fast lane's "how is it going" (progressRecord). */
  PROGRESS: 'state/progress.json',
  PROJECTS_PREFIX: 'claude/projects/',
  /** Session transcripts, kept for good outside the expiring `claude/` prefix. */
  TRANSCRIPTS_PREFIX: 'transcripts/',
  /** Live background tasks of the session, one JSON record each (backgroundRecord). */
  BACKGROUND_PREFIX: 'state/background/',
  /** Plans from plan mode (Markdown, one object per version, the owner's decision appended); never expire. */
  PLANS_PREFIX: 'plans/',
  /** Claude Code's auto memory of each project, outside the expiring prefixes. */
  MEMORY_PREFIX: 'memory/',
} as const;

/**
 * Rebuilt / reinstalled on start or on demand: not worth saving (paths from the working copy's root). The tracked
 * .gitkeep in the Lambda layer stays ([!.]*), so a restored working copy has no deleted file.
 */
export const WORKSPACE_EXCLUDES = [
  'dist',
  'playwright-report',
  'test-results',
  'coverage',
  'terraform/.terraform',
  'terraform/lambda/layer/python/[!.]*',
  'terraform/lambda/*.zip',
];

/** Excluded at any depth: every package install and Python caches. */
export const WORKSPACE_EXCLUDES_ANYWHERE = ['node_modules', '__pycache__'];

/**
 * Worker mode → SDK permission mode. `bypass` and `manual` both run Claude Code's `default` mode, so every permission
 * prompt reaches canUseTool: bypass allows it there, manual asks the owner.
 */
export const SDK_MODES: Record<string, string> = {
  bypass: 'default',
  auto: 'auto',
  manual: 'default',
  plan: 'plan',
};
