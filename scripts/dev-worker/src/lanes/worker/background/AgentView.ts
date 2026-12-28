import type { AgentSteps } from '../../../utils/turns/AgentStepsView';
import type { TurnStep } from '../../../types/turnSteps';
import type { StepResult } from '../turns/StepRecorder';

/** A part of a subagent's stream, already as the chat may show it; `key`: the same in its history. */
export type AgentItem =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'step'; key: string; step: TurnStep }
  | { kind: 'result'; key: string; result: StepResult };

/** Texts that go as one message. */
export interface AgentTexts {
  texts: string[];
}

/** A chat message with steps of the subagent: edited in place while one of them can change. */
export interface AgentStepsMessage extends AgentSteps {
  steps: TurnStep[];
  /** Telegram's id, once it is sent. */
  messageId?: number;
  /** What the chat shows of it (as JSON); undefined: nothing yet, or unknown after a failed edit. */
  shown?: string;
  /** The place in line for its next send or edit; undefined: the chat shows its newest state. */
  changed?: number;
  /** Its steps without a result get none any more. */
  closed: boolean;
  /** Telegram refused it as a rich message: one line per step. */
  plain: boolean;
}

/** The subagent shown in the chat, and what its view still has to send (AgentMessages). */
export interface AgentView {
  taskId: string;
  /** Its texts the chat has shown (the main agent's next answer does not repeat them). */
  texts: string[];
  sending: Promise<void>;
  /** Streamed since the last send, in order. */
  incoming: AgentItem[];
  /** Not in the chat yet, in the order it goes there. */
  queue: (AgentTexts | AgentStepsMessage)[];
  /** The messages with steps that may still change; the newest takes the next step while it is `current`. */
  messages: AgentStepsMessage[];
  current: AgentStepsMessage | null;
  /** Steps without a result: tool_use id → the step and its message. */
  open: Map<string, { step: TurnStep; message: AgentStepsMessage }>;
  /** The keys of the history read when the view opened: one of them streamed later is not shown again. */
  known: Set<string>;
  /** Steps so far (the number of the last one), and changes so far (`changed`). */
  steps: number;
  changes: number;
  /** Telegram refused a rich message in this view: new ones are plain. */
  plain: boolean;
  /** The last send of a new message failed: it goes with the next change, not by itself. */
  stalled: boolean;
  /** The owner left before the replay was through: what was not sent of it stays out. */
  cut: boolean;
  /** The view ends: no redraw is wanted any more, only its last state; `closed`: that went out, nothing follows. */
  ended: boolean;
  closed: boolean;
  /** The next send is scheduled or on its way (`flushTimer`: until it starts); when the last one began (ms). */
  flushing: boolean;
  flushTimer: NodeJS.Timeout | null;
  lastFlushAt: number;
}

export function newAgentView(taskId: string): AgentView {
  return {
    taskId,
    texts: [],
    sending: Promise.resolve(),
    incoming: [],
    queue: [],
    messages: [],
    current: null,
    open: new Map(),
    known: new Set(),
    steps: 0,
    changes: 0,
    plain: false,
    stalled: false,
    cut: false,
    ended: false,
    closed: false,
    flushing: false,
    flushTimer: null,
    lastFlushAt: 0,
  };
}
