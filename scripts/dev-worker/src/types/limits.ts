import type { IncomingMessage } from './chat';
import type { InlineKeyboard } from './telegram';

/** `active` until it runs (`done`) or the owner presses "✖️ Don't continue" (`cancelled`). */
export type ContinuationState = 'active' | 'cancelled' | 'done';

/**
 * The lane a continuation goes to after the reset: the fast lane (the owner's messages its own Claude refused: it
 * answers them itself, as if they had just come) or the worker (its interrupted work, or messages the worker's Claude
 * refused).
 */
export type ContinuationLane = 'fast-lane' | 'worker';

/**
 * The owner's task the plan limit interrupted (constants/limits.ts LIMIT_CONTINUATION.KEY), shared by both lanes: when
 * it continues, and the owner's messages kept meanwhile (delivered with it, oldest first). A running worker continues
 * it itself at the reset; a worker that stops before that leaves a one-off scheduled task (`taskId`) to do it.
 */
export interface LimitContinuation {
  state: ContinuationState;
  /** The limit's window (the SDK's rateLimitType), when known. */
  limitType: string | null;
  /** When the limit resets (unix seconds). */
  resetsAt: number;
  /** The reset is Claude Code's text's, cut down to the minute (utils/claude/ClaudeLimits.ts effectiveReset). */
  approximate?: boolean;
  /**
   * When the task continues (unix seconds): just after the reset by the running worker, or the scheduled task's time
   * once the worker stopped before that.
   */
  continueAt: number;
  /**
   * The scheduled task that continues it, set when the worker stopped while it was active: recorded before the task is
   * written and kept after a cancel, so "✖️ Don't continue" always finds it and either lane knows the task when it
   * comes.
   */
  taskId: string | null;
  /** Tool steps the refused turn had made. */
  steps: number;
  /**
   * No task of the worker was interrupted: a message of the owner's was refused (either lane), and the continuation is
   * only the queued messages, the refused one first. Absent: the worker's owner turn was refused.
   */
  queueOnly?: boolean;
  /**
   * Whose continuation it is, set by the lane the limit refused first (absent, a record of an older version: the
   * worker's). The worker's interrupted work makes it the worker's, whoever began it.
   */
  lane?: ContinuationLane;
  /**
   * The refused turn was not started by the owner's message (Claude's own turn for a background task's result): what
   * started it (the task notifications), sent to Claude again with the continuation. Never the owner's words.
   */
  prompt?: string;
  /**
   * The Claude token the limit belongs to (ClaudeTokenIdentity: the start of its SHA-256, never the token): a lane with
   * another token takes the limit as over. Absent (a record of an older version): the current token's.
   */
  tokenHash?: string;
  createdAt: string;
  /** The owner's messages sent while the limit lasted, oldest first. */
  queue: IncomingMessage[];
}

/**
 * What "✖️ Don't continue" found (LimitContinuationStore.cancel): `cancelled` by this press (the record as it was, with
 * its queue and task); `already-cancelled` by an earlier press (or a retry of this one); `continued` (the task has run
 * or runs now); `none` (no record, or one of another limit than the button's).
 */
export type CancelOutcome =
  | { outcome: 'cancelled'; record: LimitContinuation }
  | { outcome: 'already-cancelled' | 'continued' | 'none' };

/**
 * What starting a continuation found (LimitContinuationStore.begin): `started` (written: a new one), `joined` (one was
 * active: the worker's refused task joined it, written), `queued` (one was active: the messages joined its queue),
 * `cancelled` ("✖️ Don't continue" was pressed for this limit: nothing continues), `full` (its queue is full). Only
 * `started` begins a limit episode: its line alone has "✖️ Don't continue".
 */
export type BeginOutcome =
  | { outcome: 'started' | 'joined' | 'queued'; record: LimitContinuation }
  | { outcome: 'cancelled' | 'full' };

/**
 * The line of a refusal whose request continues by itself after the reset, with "✖️ Don't continue" (`keyboard`) when it
 * begins the limit episode; a later refusal in the same episode only "📥 Queued" (no keyboard).
 */
export interface ContinuationLine {
  text: string;
  keyboard?: InlineKeyboard;
}

/** A plan window the limit simulation refuses with (constants/limits.ts LIMIT_SIMULATION.HEADER_WINDOWS). */
export type SimulatedClaim = 'five_hour' | 'seven_day';

/** A simulated plan limit (`/simlimit`): its window and its reset (unix seconds). */
export interface SimulatedPlanLimit {
  claim: SimulatedClaim;
  resetsAt: number;
}

/**
 * A copy of the simulated window in the state bucket (LIMIT_SIMULATION.WORKER_KEY / FAST_LANE_KEY): on until its reset,
 * or off (`/simlimit off` writes it: the fast lane's role cannot delete its copy).
 */
export type SimulatedLimitRecord = ({ state: 'on' } & SimulatedPlanLimit) | { state: 'off' };

/** What `/simlimit …` asks for: a window of `minutes` from now, the simulation off, or the usage line. */
export type SimulatedLimitCommand =
  { kind: 'on'; limit: SimulatedPlanLimit; minutes: number } | { kind: 'off' } | { kind: 'usage' };
