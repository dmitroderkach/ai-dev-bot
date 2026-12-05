/** A call whose failure means the owner loses something (an answer, a gate request, a save, a voice message…). */
export interface CriticalFailure {
  /** What did not happen, in the owner's language (the chat line: "⚠️ Не вдалося: <what> (<service>)"). */
  what: string;
  /** The external service (Telegram, S3, SQS, Lambda, Google, GitHub, Claude…). */
  service: string;
  /** The operation, for the logs and the metric (e.g. sendMessage, putObject). */
  operation: string;
  error: unknown;
  /** Extra fields for the log line. */
  context?: Record<string, unknown>;
}

/** A call nobody loses anything by (typing, status edits, heartbeats, a chat log line, a cache refresh). */
export interface BestEffortFailure {
  /** Why it is best effort / what it was for (logged; the "degraded" chat line names it). */
  reason: string;
  service: string;
  operation: string;
  error: unknown;
  context?: Record<string, unknown>;
}
