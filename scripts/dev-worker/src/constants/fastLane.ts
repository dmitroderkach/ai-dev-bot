/** The fast lane (docs/DEV_WORKER.md "Fast lane"): its keys, limits and timings. */
export const FAST_LANE = {
  /** Hand-overs for dev-bot: one object per task, read once by dev-bot's hand_over. */
  HANDOVER_PREFIX: 'fast-lane/handover/',
  /** The fast lane's own session in the state bucket, resumed across invocations. */
  SESSION_KEY: 'fast-lane/session.json',
  TRANSCRIPT_KEY: 'fast-lane/transcript.jsonl',
  /** The on-call runs the fast lane has looked at (its own list: the worker keeps one in its meta). */
  ONCALL_HANDLED_KEY: 'fast-lane/oncall-handled.json',
  /** The owner chat's command menu the fast lane set last (a hash of it): set again only when it differs. */
  CHAT_MENU_KEY: 'fast-lane/chat-menu.json',
  /** The event telegram-setup invokes the fast lane with after a deploy: the chat menu checked and set if it changed. */
  REFRESH_MENU_EVENT: { action: 'refresh_menu' },
  MCP_NAME: 'fast_lane',
  /** Built-in tools Claude Code may use: none but asking the owner. */
  BUILTIN_TOOLS: ['AskUserQuestion'],
  /**
   * No message and no turn for this long: the invocation ends (10 s, owner 2026-11-17: an invocation is billed while it
   * waits). IDLE_SECONDS overrides it.
   */
  IDLE_SECONDS: 10,
  /** Stop this long before the Lambda's deadline (save the session, answer the invocation). */
  DEADLINE_MARGIN_MS: 90_000,
  /** A tool ends this long before that, so the model can still answer with what it got. */
  ANSWER_RESERVE_MS: 30_000,
  /** The deadline of an invocation without one (a local run). */
  DEFAULT_DEADLINE_MS: 900_000,
  RECEIVE_WAIT_SECONDS: 5,
  /** /tmp is the only writable place in a Lambda; Claude Code's home and the working directory live there. */
  HOME: '/tmp/fast-lane',
  /** A voice reply still on its way at the end: waited for up to the deadline minus this. */
  VOICE_SETTLE_MARGIN_MS: 30_000,
  /** The Gemini speech budget pull is awaited at most this long before the invocation ends. */
  BUDGET_PULL_WAIT_MS: 10_000,
  /** A session that is not kept is given this long to end. */
  SESSION_END_WAIT_MS: 10_000,
  /** A file the owner sent is opened by view_attachment up to this size. */
  ATTACHMENT_MAX_BYTES: 10 * 1024 * 1024,
  /** On-call reports read by the analyst (the rest of the on-call settings: constants/oncall.ts). */
  ONCALL_REPORT_MAX_BYTES: 4 * 1024 * 1024,
} as const;
