import type { IncomingMessage } from './chat';

/**
 * How the interrupted task continues: `wait`, the worker stays up and continues it itself after the reset;
 * `scheduled`, a one-off scheduled task starts the worker after the reset (a limit that outlasts the idle stop).
 */
export type ContinuationMode = 'wait' | 'scheduled';

/** `active` until it runs (`done`) or the owner presses "✖️ Don't continue" (`cancelled`). */
export type ContinuationState = 'active' | 'cancelled' | 'done';

/**
 * The owner's task the plan limit interrupted (constants/limits.ts LIMIT_CONTINUATION.KEY), shared by both lanes: when
 * and how it continues, and the owner's messages kept meanwhile (delivered with it, oldest first).
 */
export interface LimitContinuation {
  state: ContinuationState;
  mode: ContinuationMode;
  /** The limit's window (the SDK's rateLimitType), when known. */
  limitType: string | null;
  /** When the limit resets (unix seconds). */
  resetsAt: number;
  /** The reset is Claude Code's text's, cut down to the minute (utils/claude/ClaudeLimits.ts effectiveReset). */
  approximate?: boolean;
  /** When the task continues (unix seconds). */
  continueAt: number;
  /** The scheduled task that continues it (`scheduled`). */
  taskId: string | null;
  /** Tool steps the refused turn had made. */
  steps: number;
  createdAt: string;
  /** The owner's messages sent while the limit lasted, oldest first. */
  queue: IncomingMessage[];
}
