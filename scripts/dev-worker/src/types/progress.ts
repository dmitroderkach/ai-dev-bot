/** The worker process's own state in its progress record. */
export type WorkerState = 'starting' | 'running' | 'stopping' | 'stopped';

/** What the progress record says about the worker, with its age taken into account (workerLiveness). */
export type WorkerLiveness =
  'busy' | 'running' | 'starting' | 'stopping' | 'stopped' | 'stale' | 'unknown';

/** A PR or workflow run the worker waits on. */
export interface WaitingOn {
  kind: 'pr' | 'run';
  id: string;
  url: string;
}

/** The worker's progress record (state/progress.json). */
export interface ProgressRecord {
  updatedAt?: string;
  worker?: WorkerState;
  turnActive?: boolean;
  awaitingAnswer?: boolean;
  purpose?: string | null;
  step?: string | null;
  steps?: number;
  backgroundTasks?: { id?: string; type?: string; description?: string; since?: string }[];
  waitingOn?: WaitingOn[];
  agents?: { description?: string; since?: string }[];
  lastAnswerAt?: string | null;
  /**
   * The worker on Hetzner, asleep: its server stays until then (ISO; the hour is billed already), and a message
   * before then wakes the worker on it. Absent elsewhere.
   */
  serverUntil?: string;
}

/** A chat log line (state/chat-log.jsonl). */
export interface ChatLogEntry {
  at: string;
  role: 'owner' | 'worker' | 'fast-lane' | string;
  kind?: string;
  lane?: string;
  text: string;
}

/** The other lane's exchanges since a cursor (laneDelta). */
export interface LaneDelta {
  lines: string[];
  latest: string | null;
  total: number;
  timeZone: string;
}

/** A GitHub Actions run as the on-call note reads it. */
export interface OncallRun {
  id: number;
  updated_at: string;
  html_url?: string;
  created_at?: string;
  conclusion?: string | null;
  status?: string;
}

/** A Gemini speech budget state (state/voice-usage.json) with Google's figures and the flags of both lanes. */
export interface SpeechUsage {
  period?: string;
  usd?: number;
  budget?: number;
  currency?: string;
  updatedAt?: string | null;
  waitingSince?: string | null;
  warned?: string;
  exhausted?: string;
  staleNoted?: string;
  /** Since when the pulls find nothing newer than the figure (utils/voice/SpeechBudget.ts quietAfterPull). */
  quiet?: BudgetQuiet;
  /** The pulls fail (utils/voice/SpeechBudget.ts pullErrorAfter); gone with the first pull that works. */
  pullError?: BudgetPullError;
}

/** Failing pulls of the budget figure: since when, and whether the owner was told. */
export interface BudgetPullError {
  since: string;
  noted?: boolean;
}

/** The pulls that found no newer budget figure: which figure, since which pull, and the last such pull. */
export interface BudgetQuiet {
  /** `updatedAt` of the figure (`waitingSince` when there has been none). */
  figure: string;
  since: string;
  lastPullAt: string;
}
