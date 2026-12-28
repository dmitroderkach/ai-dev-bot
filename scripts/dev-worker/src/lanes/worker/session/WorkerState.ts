import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { injectable } from '../../../di/decorators';
import type { BackgroundRecord } from '../../../utils/background/BackgroundRecords';
import type { VoiceTrigger } from '../../../utils/voice/VoiceMode';

/** meta.json of the worker: the session, the settings it mirrors and the on-call runs it has seen. */
export interface WorkerMeta {
  sessionId?: string | null;
  savedAt?: string;
  model?: string;
  mode?: string;
  effort?: string | null;
  timeZone?: string;
  autoCompactWindow?: number | null;
  voiceMode?: string;
  voiceName?: string;
  voiceModel?: string;
  oncallHandled?: number[];
  statusMessageId?: number | null;
  [key: string]: unknown;
}

/** A turn in progress (a message of the owner, or one Claude starts for a finished background task). */
export interface TurnState {
  progress: { message_id: number } | null;
  progressSent?: Promise<{ message_id: number } | null>;
  /**
   * The redraws of "⏳ Working…" on their way (a step, the wait for the owner's answer), one after another; unset when
   * none is. The turn's end waits for them, so its final status is the last edit.
   */
  redraws?: Promise<void>;
  /** How many redraws were asked for: only the newest one still waiting goes. */
  redrawsAsked?: number;
  /** The turn ended: no redraw goes any more (nor a retry of one). */
  finished?: boolean;
  started: number;
  steps: number;
  lastEdit: number;
  /** Names the turn in its step details' record and buttons; set with its first step. */
  turnId?: string;
  /** The status line of the moment ("⏳ Working… step N: …", the wait for the owner). */
  line?: string;
  /** The page of the step details the owner opened in the status message (TURN_STEPS); unset: closed. */
  page?: string;
  /** What the status message shows, to skip an edit that changes nothing; unset: unknown. */
  shown?: string;
  /** The status message shows the step details, or may (an edit without an answer). */
  detailsShown?: boolean;
  /** The next redraw of the open details. */
  redrawTimer?: NodeJS.Timeout;
  /** The last edit of the status message, once it began. */
  closing?: Promise<void>;
  /** Claude only takes note of a worker note (e.g. a new chat language): no progress line, its reply is not posted. */
  quiet?: boolean;
  /** The owner's task: a message of the owner started it or joined it (a plan limit that refuses it continues it). */
  owner?: boolean;
}

/** A live background task of the session as `/background` shows it. */
export interface BackgroundTaskView {
  type: string;
  description: string;
  since: number;
}

/** A subagent of the session (`/agents`). */
export interface AgentState {
  description: string;
  type: string;
  toolUseId: string | null;
  since: number;
  ended: string | false;
  summary?: string;
  toolUses?: number | null;
  endedAt?: number;
  /** The SDK's id of its current run (a resumed subagent keeps its task id and gets a new run id), if given. */
  runId?: string | null;
  /** Listed in the SDK's live background tasks (`background_tasks_changed`) the last time they changed. */
  live?: boolean;
}

/** The subagent shown in the chat. */
export interface AgentView {
  taskId: string;
  steps: string[];
  stepsMessage: { message_id: number } | null;
  texts: string[];
  sending: Promise<void>;
  /** Its streamed messages not in the chat yet (sent coalesced, at most once per AGENT_MIRROR_INTERVAL_MS). */
  pending?: { texts: string[]; steps: string[] };
  /** The coming send of `pending`, and when the last one went (ms). */
  flushTimer?: NodeJS.Timeout | null;
  lastFlushAt?: number;
}

/** A tool call of the session (the command / prompt of a background task). */
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

/** The owner's prompt a `🔁 Retry` button sends again, and what its answer is for. */
export interface RetryPrompt {
  text: string;
  trigger: VoiceTrigger | null;
}

/** Why the worker is stopping. */
/** `down`: dev-bot's /down on Hetzner (a queue message): the worker stops, its server stays to its billed hour. */
export type StopReason = 'sigterm' | 'idle' | 'crash' | 'down';

/**
 * The worker run's shared state: the session handle, meta.json, the turn, the background tasks and subagents, and the
 * lifecycle flags. One instance per process; the services read and change it (it carries no logic of its own except
 * the stop request, which the lane subscribes to).
 */
@injectable()
export class WorkerState {
  /** meta.json of the last save / load, or null. */
  public meta: WorkerMeta | null = null;
  /** The SDK query (Claude Code process) of the session. */
  public session: Query | null = null;
  /** The model the session reports (its init message). */
  public sessionModel: string | null = null;
  /** Turn in progress; null while Claude is idle. */
  public turn: TurnState | null = null;
  /** The current step of the turn, as the in-chat progress message shows it. */
  public currentStep: string | null = null;
  /** The owner's message the current work serves (recorded with the background tasks it starts). */
  public turnPurpose: string | null = null;
  /** A message from the owner was delivered during the current turn (its end may be the cut-off of that turn). */
  public deliveredMidTurn = false;
  /** The owner stopped the running turn (/stop): its end is not an error to report. */
  public stoppedByOwner = false;
  /** Live background tasks of the session (Bash / subagents), by task id. */
  public backgroundTasks = new Map<string, BackgroundTaskView>();
  /** Tool calls of the current turn still waiting for their result (blocking commands in the foreground). */
  public readonly foregroundToolIds = new Set<string>();
  /** Recent tool calls: tool_use id → call. */
  public readonly toolCalls = new Map<string, ToolCall>();
  /**
   * The background task notifications since the last turn ended, as Claude got them: what a turn Claude starts by itself
   * is for (a plan limit that refuses it sends them again with the continuation).
   */
  public turnNotifications: string[] = [];
  /** `task_started` messages: task_id → message. */
  public readonly taskStarts = new Map<string, Record<string, unknown>>();
  /** Background tasks recorded in S3: task_id → record. */
  public readonly recordedTasks = new Map<string, BackgroundRecord>();
  /** Subagents of the session: task_id → state. */
  public readonly agents = new Map<string, AgentState>();
  /** The subagent shown in the chat, or null (the main agent). */
  public viewing: AgentView | null = null;
  /** Main agent answers held while a subagent is shown. */
  public readonly heldAnswers: string[] = [];
  /** ExitPlanMode / EnterPlanMode tool calls whose result sets the mode: tool_use_id → mode. */
  public readonly modeAfterTool = new Map<string, string>();
  /** Mode tool calls Claude made on its own (EnterPlanMode). */
  public readonly selfModeTools = new Set<string>();
  /** Context usage before a `/compact` in progress: its result is reported instead of an answer. */
  public compacting: { before: unknown } | null = null;
  /** Notes for Claude added to the next message delivered to it (e.g. a new time zone). */
  public readonly notesForClaude: string[] = [];
  /** The chat language changed in the running session: told to Claude at once, or with the next owner message. */
  public languageNote: string | null = null;
  /** The last owner message sent to Claude as a new turn (what `🔁 Retry` sends again). */
  public lastPrompt: string | null = null;
  /** Retry buttons: id → the prompt to send again (once). */
  public readonly retryPrompts = new Map<string, RetryPrompt>();
  /** When the last answer went out (the watchdog compares it). */
  public lastAnswerAt = new Date().toISOString();
  /** Last real activity (message, button, turn step): the idle timer counts from it. */
  public lastActivity = Date.now();
  /** The owner's last message or button press: under the plan limit the idle timer counts from it (not from turns). */
  public lastOwnerActivity = Date.now();
  /** The worker process's state in the progress record: starting → running → stopping → stopped. */
  public workerState = 'starting';
  /** When this process started (the pinned status shows it). */
  public readonly startingSince = new Date().toISOString();
  /** Memory / plans were restored from S3 this run: only then may a save delete files gone locally. */
  public memoryRestored = false;
  public plansRestored = false;
  public stopReason: StopReason | null = null;
  public stopping = false;
  /** Asleep on a server kept to its billed hour (Hetzner, ServerHold): until when, ISO; null elsewhere. */
  public serverUntil: string | null = null;
  private stopListener: (() => void) | null = null;

  /** Ask the lane to stop for `reason` (the first reason wins). */
  public requestStop(reason: StopReason): void {
    this.stopReason ??= reason;
    this.stopListener?.();
  }

  /** The lane's stop (set once by the lane). */
  public onStop(listener: () => void): void {
    this.stopListener = listener;
  }

  /** Change meta.json's copy (a shallow merge). */
  public patchMeta(patch: Partial<WorkerMeta>): WorkerMeta {
    this.meta = { ...(this.meta ?? {}), ...patch };
    return this.meta;
  }

  /** The session's subagents still running. */
  public runningAgents(): [string, AgentState][] {
    return [...this.agents.entries()].filter(([, agent]) => !agent.ended);
  }
}
