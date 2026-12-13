/**
 * The worker's progress record (`state/progress.json`) and its liveness: what the record holds, what it says about the
 * worker with its age taken into account (one rule for every reader), the PRs / runs the worker waits on, and the
 * worker's state as one line for the fast lane.
 */
import type { ProgressRecord, WaitingOn, WorkerLiveness, WorkerState } from '../../types/progress';
import { validBackgroundTaskId } from '../background/BackgroundRecords';
import { projectConfig } from '../Project';
import { clipText } from '../telegram/TextClip';

const MINUTE_MS = 60 * 1000;
const SECOND_MS = 1000;

/** Most characters kept of a request or a step, and the most tasks / subagents kept. */
const PROGRESS_PURPOSE_MAX = 1000;
const PROGRESS_STEP_MAX = 300;
const PROGRESS_TASKS_MAX = 20;

/** The worker process's own states in the progress record. */
export const WORKER_STATES: WorkerState[] = ['starting', 'running', 'stopping', 'stopped'];

/** A running worker rewrites its progress record at least this often (a heartbeat), also when nothing changed. */
export const PROGRESS_HEARTBEAT_MS = 5 * MINUTE_MS;

/** A `running` record older than this (three heartbeats missed) is a worker that crashed or was killed. */
export const RUNNING_STALE_MS = 15 * MINUTE_MS;

/** A `starting` record older than this is a start that failed. */
export const STARTING_STALE_MS = 15 * MINUTE_MS;

/** A `stopping` record older than this is a stop that died before writing `stopped`. */
export const STOPPING_STALE_MS = 15 * MINUTE_MS;

/** A record without the state field (an older worker image) older than this means the worker is not running. */
export const LEGACY_STALE_MS = 15 * MINUTE_MS;

/**
 * What the progress record says about the worker, with its age taken into account (one rule for every reader: the
 * pinned status, the fast lane's note and its commands).
 */
export function workerLiveness(
  progress: ProgressRecord | null | undefined,
  now: number = Date.now()
): WorkerLiveness {
  if (!progress) return 'stopped';
  const updated = Date.parse(progress.updatedAt ?? '');
  const age = Number.isNaN(updated) ? Infinity : now - updated;
  if (progress.worker === 'running') {
    if (age > RUNNING_STALE_MS) return 'stale';
    return progress.turnActive ? 'busy' : 'running';
  }
  if (progress.worker === 'starting') return age > STARTING_STALE_MS ? 'stale' : 'starting';
  // Stopping: its final save (s3 sync --delete of memory and plans) is still to come, so it is not asleep yet
  if (progress.worker === 'stopping') return age > STOPPING_STALE_MS ? 'stale' : 'stopping';
  if (progress.worker === 'stopped') return 'stopped';
  return age > LEGACY_STALE_MS ? 'stopped' : 'unknown';
}

/**
 * The worker certainly does not run: its record says stopped, or nobody refreshed a running / starting / stopping
 * record in time. The fast lane may then write the worker's memory and plans itself.
 */
export const workerAsleepNow = (
  progress: ProgressRecord | null | undefined,
  now: number = Date.now()
): boolean => ['stopped', 'stale'].includes(workerLiveness(progress, now));

/**
 * workerAsleepNow from a read of the progress record: a missing record (the read returns null) counts as asleep, a
 * failed read does not: the caller hands the change over instead of writing.
 */
export async function workerAsleepFromRead(
  readProgress: () => Promise<ProgressRecord | null>,
  now: number = Date.now()
): Promise<boolean> {
  let progress: ProgressRecord | null;
  try {
    progress = await readProgress();
  } catch {
    // Not proof of sleep: the change is handed over instead (the reader logged the failure)
    return false;
  }
  return workerAsleepNow(progress, now);
}

/** The worker can take a message or a control message now (running, busy or starting: it queues them). */
export const workerReachable = (
  progress: ProgressRecord | null | undefined,
  now: number = Date.now()
): boolean => ['running', 'busy', 'starting'].includes(workerLiveness(progress, now));

const WAITING_ON_MAX = 10;

/**
 * The PRs and workflow runs the worker waits on, from its background tasks' descriptions and commands: GitHub PR /
 * run URLs, `gh pr checks <n>`, `gh pr view <n>`, `gh run watch <id>`, `gh run view <id>`.
 */
export function waitingOn(
  tasks: { description?: string; command?: string }[] | null | undefined,
  repo: string = projectConfig().repo
): WaitingOn[] {
  const found = new Map<string, WaitingOn>();
  const add = (kind: 'pr' | 'run', id: string, url: string) => {
    const key = `${kind}:${id}`;
    if (!found.has(key) && found.size < WAITING_ON_MAX)
      found.set(key, { kind, id: String(id), url });
  };
  const base = `https://github.com/${repo}`;
  for (const task of tasks ?? []) {
    const text = [task?.description, task?.command].filter(Boolean).join('\n');
    for (const [, owner, number] of text.matchAll(
      /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g
    ))
      add('pr', number, `https://github.com/${owner}/pull/${number}`);
    for (const [, owner, id] of text.matchAll(
      /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)/g
    ))
      add('run', id, `https://github.com/${owner}/actions/runs/${id}`);
    for (const [, number] of text.matchAll(/\bgh\s+pr\s+(?:checks|view)\s+#?(\d+)/g))
      add('pr', number, `${base}/pull/${number}`);
    for (const [, id] of text.matchAll(/\bgh\s+run\s+(?:watch|view)\s+(\d+)/g))
      add('run', id, `${base}/actions/runs/${id}`);
  }
  return [...found.values()];
}

/** What the worker knows of itself when it writes its progress record. */
export interface ProgressInput {
  purpose?: string | null;
  step?: string | null;
  steps?: number;
  backgroundTasks?: {
    id?: string;
    type?: string;
    description?: string;
    since: number | string;
    command?: string;
  }[];
  lastAnswerAt?: string | null;
  turnActive?: boolean;
  worker?: WorkerState;
  awaitingAnswer?: boolean;
  agents?: { description?: string; since: number | string }[];
  serverUntil?: string | null;
  now?: Date;
}

/**
 * The worker's progress record (`state/progress.json`), what the fast lane answers "how is it going" from: the request being
 * worked on, the current step, running background tasks (with their task ids), the PRs / runs the worker waits on,
 * the last answer. Small by design (texts clipped, at most PROGRESS_TASKS_MAX tasks).
 */
export function progressRecord({
  purpose,
  step,
  steps,
  backgroundTasks,
  lastAnswerAt,
  turnActive,
  worker = 'running',
  awaitingAnswer = false,
  agents = [],
  serverUntil = null,
  now = new Date(),
}: ProgressInput): ProgressRecord {
  const running = [...(backgroundTasks ?? [])];
  const tasks = running.slice(0, PROGRESS_TASKS_MAX).map((task) => ({
    ...(validBackgroundTaskId(task.id) ? { id: task.id } : {}),
    type: task.type,
    description: clipText(task.description, PROGRESS_STEP_MAX),
    since: new Date(task.since).toISOString(),
  }));
  return {
    updatedAt: now.toISOString(),
    worker: WORKER_STATES.includes(worker) ? worker : 'running',
    turnActive: Boolean(turnActive),
    awaitingAnswer: Boolean(turnActive && awaitingAnswer),
    purpose: turnActive && purpose ? clipText(purpose, PROGRESS_PURPOSE_MAX) : null,
    step: turnActive && step ? clipText(step, PROGRESS_STEP_MAX) : null,
    steps: turnActive ? (steps ?? 0) : 0,
    backgroundTasks: tasks,
    waitingOn: waitingOn(running),
    // The running subagents (the fast lane's /agents): what each does and since when
    agents: [...(agents ?? [])].slice(0, PROGRESS_TASKS_MAX).map((agent) => ({
      description: clipText(agent.description, PROGRESS_STEP_MAX),
      since: new Date(agent.since).toISOString(),
    })),
    lastAnswerAt: lastAnswerAt ?? null,
    // Only on Hetzner, asleep on a server kept to its billed hour (records elsewhere are unchanged)
    ...(serverUntil ? { serverUntil } : {}),
  };
}

const ageText = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / SECOND_MS));
  const twoMinutes = 120;
  if (seconds < twoMinutes) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < twoMinutes ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
};

/**
 * The working worker's state as one line, from its progress record (null: none), for the fast lane: running /
 * stopped, busy with a turn (what for, the current step) or idle, waiting for the owner's answer, background tasks,
 * and how old the record is.
 */
export function workerStateLine(
  progress: ProgressRecord | null | undefined,
  now: number = Date.now()
): string {
  if (!progress)
    return 'Working worker: no progress record (state unknown; it has not run since the record exists).';
  const age = progress.updatedAt ? ageText(now - Date.parse(progress.updatedAt)) : '?';
  const liveness = workerLiveness(progress, now);
  if (liveness === 'stale')
    return `Working worker: not running (its record says ${progress.worker} but was not refreshed for ${age}: it crashed or was killed; treat it as asleep).`;
  const state = progress.worker ?? 'unknown (an older record without the state)';
  const parts = [`Working worker: ${state} (record updated ${age} ago)`];
  if (progress.worker !== 'stopped' && progress.turnActive) {
    parts.push(
      `busy with a turn${progress.awaitingAnswer ? ", waiting for the owner's answer" : ''}`
    );
    if (progress.purpose)
      parts.push(`request: "${clipText(String(progress.purpose).replace(/\s+/g, ' '), 300)}"`);
    if (progress.step) parts.push(`step ${progress.steps ?? '?'}: ${clipText(progress.step, 200)}`);
  } else if (progress.worker === 'running') {
    // Running and free: the owner's follow-ups to its work are still handed over to it (fast-lane-prompt.md)
    parts.push('free, between turns');
  }
  const tasks = progress.backgroundTasks ?? [];
  if (progress.worker !== 'stopped' && tasks.length)
    parts.push(`background tasks: ${tasks.length}`);
  const waiting = progress.worker !== 'stopped' ? (progress.waitingOn ?? []) : [];
  if (waiting.length)
    parts.push(
      `waiting on ${waiting.map((item) => `${item.kind === 'pr' ? 'PR' : 'run'} ${item.url}`).join(', ')}`
    );
  return `${parts.join('; ')}.`;
}
