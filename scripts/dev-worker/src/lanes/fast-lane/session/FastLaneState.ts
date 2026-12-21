import { FAST_LANE } from '../../../constants/fastLane';
import { injectable } from '../../../di/decorators';
import type { IncomingMessage } from '../../../types/chat';
import type { ContextUsage } from '../../../types/settings';
import type { ClaudeLimit } from '../../../utils/claude/ClaudeLimits';
import type { TurnHandovers } from '../../../utils/fast-lane/HandOverMessages';
import type { PlanWindow } from '../../../utils/state/StatusView';

/** The fast lane's settings for this invocation (its own and the shared time zone). */
export interface FastLaneSettingsNow {
  model: string;
  effort: string | null;
  autoCompactWindow: number | null;
  timeZone: string;
}

/** Timings of the turn in progress (ms from the message's receipt): one JSON line when it ends. */
export interface TurnTiming {
  start: number;
  promptReadyMs?: number;
  sdkReadyMs?: number;
  firstTextMs?: number;
  answerSentMs?: number;
}

/** A message that came while the lane compacted its own session: its prompt and the message. */
export interface QueuedPrompt {
  prompt: string;
  message: IncomingMessage;
}

export const NO_HANDOVERS: TurnHandovers = {
  messages: 0,
  handedOver: 0,
  failed: false,
  gateAsked: false,
};

/**
 * The fast lane's state within a sandbox (Lambda keeps the process between invocations of one sandbox): its settings,
 * the pinned message's id, the turn in progress (its messages, hand-overs, timing, voice trigger, a compaction), and
 * the cursors of the notes. Shared by the lane's services; reset where an invocation ends.
 */
@injectable()
export class FastLaneState {
  public settings: FastLaneSettingsNow = {
    model: 'sonnet',
    effort: 'low',
    autoCompactWindow: null,
    timeZone: 'Europe/Warsaw',
  };
  /** The pinned message's id, shared with the worker (state/status.json). */
  public statusMessageId: number | null = null;
  /** Claude's plan windows from this lane's last rate_limit_event. */
  public planWindows: Record<string, PlanWindow> = {};
  /** The plan limit that refused this lane's last turn (until a turn passes again): no turn starts until its reset. */
  public claudeLimit: ClaudeLimit | null = null;
  public lastAnswerAt: string | null = null;
  /** When this lane last handed a task over (a sleeping worker shows as being started). */
  public lastHandoverAt: string | null = null;
  /** Writes of the shared settings started meanwhile; awaited before the invocation ends. */
  public settingWrites: Promise<unknown> = Promise.resolve();

  public turnActive = false;
  /** The owner's messages of the turn in progress (handed over as they came if the session fails). */
  public turnMessages: IncomingMessage[] = [];
  /** The kind of the owner's message the answer is for ('voice' / 'text'), null without one. */
  public voiceTrigger: string | null = null;
  public turnHandovers: TurnHandovers = { ...NO_HANDOVERS };
  /** Context usage before this lane's own `/compact` in progress: its result is reported instead of an answer. */
  public compacting: { before: ContextUsage | null } | null = null;
  /** Owner messages that came during this lane's own compaction: one new turn once it is done. */
  public afterCompact: QueuedPrompt[] = [];
  public turnTiming: TurnTiming | null = null;
  /** Why the session failed its isolation self-check (no session is used until a new one starts). */
  public isolationFailed: string | null = null;

  /** When the invocation ends at the latest (ms since the epoch); null: not known (no invocation, a test). */
  public deadline: number | null = null;

  /** The chat log time up to which the worker's exchanges are known to the fast lane's session. */
  public workerSeenAt: string | null = null;
  /** When this invocation last wrote the busy marker (null: not marked). */
  public busyMarkedAt: number | null = null;
  public lastOncallCheck = 0;

  /**
   * How long a tool may still work in this invocation (ms): up to where the invocation stops taking its turn on
   * (DEADLINE_MARGIN_MS before its end), less the time the model needs for its answer.
   */
  public toolTimeLeft(now: number = Date.now()): number {
    if (this.deadline === null) return Infinity;
    return this.deadline - FAST_LANE.DEADLINE_MARGIN_MS - FAST_LANE.ANSWER_RESERVE_MS - now;
  }

  /** A new owner turn: nothing handed over yet. */
  public newTurn(messages: number): void {
    this.turnHandovers = { ...NO_HANDOVERS, messages };
  }
}
