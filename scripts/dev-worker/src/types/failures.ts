import type { TextKey } from '../i18n/catalogues';

/** What did not happen: a phrase of the `failure` catalogue section (the chat line "⚠️ Failed: <what> (<service>)"). */
export type FailureWhat = Exclude<
  Extract<TextKey, `failure.${string}`>,
  | 'failure.critical'
  | 'failure.degraded'
  | 'failure.telegramOutage'
  | 'failure.telegramHeld'
  | 'failure.telegramDropped'
>;

/** A call whose failure means the owner loses something (an answer, a gate request, a save, a voice message…). */
export interface CriticalFailure {
  /** What did not happen (its key: the chat line says it in the chat language, the log line names the key). */
  what: FailureWhat;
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
