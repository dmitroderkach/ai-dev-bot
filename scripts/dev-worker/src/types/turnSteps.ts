/** How a step ended (`running`: no result yet). */
export type StepStatus = 'running' | 'ok' | 'error';

/** One step of a turn: a tool call of the main agent with its result, secrets masked, texts clipped. */
export interface TurnStep {
  /** Its number in the turn, from 1 (as "⏳ Working… step N" counts). */
  n: number;
  name: string;
  input: Record<string, unknown>;
  /** ms since the epoch. */
  startedAt: number;
  /** How long it took; null while it runs. */
  ms: number | null;
  status: StepStatus;
  /** null: no result yet, or dropped (`outputDropped`). */
  output: string | null;
  /** The output was dropped to keep the record within its size. */
  outputDropped?: boolean;
}

/** The steps of one turn (TURN_STEPS.KEY_PREFIX). Tool output: untrusted, for display only, never for a model. */
export interface TurnStepsRecord {
  version: number;
  turnId: string;
  /** ms since the epoch: the turn's start and the record's last write. */
  started: number;
  updatedAt: number;
  /** The turn ended: the record is complete. */
  finished: boolean;
  /** The turn's final status, what "✖️ Hide" leaves in the chat; missing until the turn ended. */
  statusLine?: string;
  /** The timeout of a Bash command that names none, when the worker sets one (BASH_DEFAULT_TIMEOUT_MS). */
  bashTimeoutMs?: number;
  steps: TurnStep[];
}
