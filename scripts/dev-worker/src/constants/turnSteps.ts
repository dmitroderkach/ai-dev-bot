/**
 * The step details of a turn (docs/DEV_WORKER.md, "Step details"): the worker keeps each step of the main turn (the full
 * tool input and its output, secrets masked) as one record per turn in the state bucket; "🔍 Details" under the turn's
 * status opens them in that message.
 */
export const TURN_STEPS = {
  /**
   * One JSON object per turn: `<prefix><turn id>.json`. Under inbox/, which the fast lane's role may read and which
   * expires by itself (dev_worker_state_retention_days, a week): no new right.
   */
  KEY_PREFIX: 'inbox/turn-steps/',
  /** The record's schema version. */
  VERSION: 1,
  /**
   * The callback kind of the buttons: `steps:<turn id>:<what>` (below) goes to the worker, under a running turn;
   * `f|steps:…` to the fast lane, under an ended one.
   */
  CALLBACK: 'steps',
  /** What a press asks for: the newest steps (and the newer ones as they come), the plain line back, else a page's index. */
  OPEN: 'new',
  HIDE: 'hide',
  /** While its steps change a turn's record is written at most this often. */
  SAVE_INTERVAL_MS: 10_000,
  /** The turn's end waits at most this long for the last write before the final status (and the owner's answer) go. */
  FINAL_SAVE_WAIT_MS: 2_500,
  /** A text longer than this is masked only at its start and its end (half of it each); the middle is cut. */
  RAW_MAX_CHARS: 200_000,
  /**
   * What is dropped at such a cut: a secret cut there no longer looks like one. Longer than any secret masked (a
   * 4096-bit private key takes 3.3k characters).
   */
  RAW_EDGE_CHARS: 8_000,
  /** One step's input (all its texts together) and the start and the end of its output: both fit one page (STEPS_PAGE). */
  INPUT_MAX_CHARS: 3_000,
  OUTPUT_HEAD_CHARS: 1_200,
  OUTPUT_TAIL_CHARS: 1_800,
  /** The input left of an old step once the record is full. */
  INPUT_REDUCED_CHARS: 300,
  /** The whole record: beyond it the oldest steps lose their output, then most of their input, then go. */
  RECORD_MAX_BYTES: 1_500_000,
  /** Claude Code's default timeout of a Bash command, unless BASH_DEFAULT_TIMEOUT_MS sets another. */
  BASH_TIMEOUT_MS: 120_000,
  BASH_TIMEOUT_VARIABLE: 'BASH_DEFAULT_TIMEOUT_MS',
} as const;

/**
 * One rich message with steps. Telegram takes more (https://core.telegram.org/bots/api#rich-message-limits: 32,768
 * characters, 500 blocks), but its apps show only the first 8,000 characters or so, closed blocks included, before
 * "Show More", and an edit folds the message again (seen live, 2026-12-28; https://telegram.org/blog/watch-apps-and-more;
 * a message was seen cut after 7,350). A page stays below that, its status line and header (about 300) not counted here.
 */
export const STEPS_PAGE = {
  MAX_CHARS: 6_800,
  MAX_BLOCKS: 100,
  /** One text of a step (its command, its output, …) with its cut line, so that a step always fits a page. */
  TEXT_MAX_CHARS: 3_100,
  /** One line of a step (a path, a description). */
  LINE_MAX_CHARS: 300,
  /**
   * Kept free in a message for the result of each step still running (a subagent's steps, whose messages keep their
   * steps): the longest recorded output with its cut line, and the time in the summary.
   */
  RESULT_ROOM_CHARS: TURN_STEPS.OUTPUT_HEAD_CHARS + TURN_STEPS.OUTPUT_TAIL_CHARS + 100,
  /** The document sent instead when Telegram refuses the rich message. */
  DOCUMENT_NAME: 'turn-steps.txt',
} as const;
