import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { LIMIT_CONTINUATION } from '../../constants/limits';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import type { IncomingMessage } from '../../types/chat';
import type {
  BeginOutcome,
  CancelOutcome,
  ContinuationLane,
  LimitContinuation,
} from '../../types/limits';
import { effectiveReset, type ClaudeLimit } from '../../utils/claude/ClaudeLimits';
import { newTaskId } from '../../utils/schedule/ScheduledRecords';
import { ScheduledTaskStore } from '../schedule/ScheduledTaskStore';
import { ClaudeTokenIdentity } from './ClaudeTokenIdentity';

const MS_PER_SECOND = 1000;

/** An ISO time without its milliseconds, as the scheduled task records keep them. */
export const isoSeconds = (seconds: number): string =>
  new Date(seconds * MS_PER_SECOND).toISOString().replace(/\.\d+Z$/, 'Z');

/** The scheduled task a continuation leaves (ScheduledTaskStore), as the caller words it. */
export interface ContinuationTask {
  /** When it runs (unix seconds). */
  continueAt: number;
  /** Its text in the chat language (what /scheduled shows). */
  text: string;
  timeZone: string;
}

/**
 * A new active continuation of `limit` (`reset`: its effective reset, unix seconds) for LimitContinuationStore.begin,
 * going on at `continueAt`: the worker's task the limit refused after `steps` steps, or the owner's refused messages
 * `queue` (then no task was interrupted). `lane`: the lane the limit refused (whose continuation it is); `prompt`: what
 * started a refused turn that was not the owner's (Claude's own turn for a background task's result), sent again with
 * the continuation.
 */
export function newContinuation(
  limit: ClaudeLimit,
  reset: number,
  continueAt: number,
  steps: number,
  queue: IncomingMessage[],
  { lane, prompt }: { lane: ContinuationLane; prompt?: string }
): LimitContinuation {
  return {
    state: 'active',
    limitType: limit.type,
    resetsAt: limit.resetsAt ?? reset,
    ...(limit.approximate ? { approximate: true } : {}),
    continueAt,
    taskId: null,
    steps,
    ...(queue.length ? { queueOnly: true } : {}),
    lane,
    ...(prompt ? { prompt } : {}),
    createdAt: new Date().toISOString(),
    queue,
  };
}

/** The limit a continuation record waits for. */
export function recordLimit(record: LimitContinuation): ClaudeLimit {
  return {
    type: record.limitType,
    resetsAt: record.resetsAt,
    ...(record.approximate ? { approximate: true } : {}),
  };
}

/** The record's limit still lasts at `now` (ms), whatever the record's state. */
export function recordLimitLasts(record: LimitContinuation | null, now = Date.now()): boolean {
  if (!record) return false;
  return (effectiveReset(recordLimit(record)) ?? 0) * MS_PER_SECOND > now;
}

/** The record is active and the limit still lasts at `now` (ms): the owner's messages are queued, not sent to Claude. */
export function queueing(record: LimitContinuation | null, now = Date.now()): boolean {
  return record?.state === 'active' && recordLimitLasts(record, now);
}

/** Whose continuation `record` is (a record of an older version: the worker's). */
export function continuationLane(record: LimitContinuation): ContinuationLane {
  return record.lane ?? 'worker';
}

/** The record is active and its limit is over at `now` (ms): the interrupted task may continue. */
export function continuationDue(record: LimitContinuation | null, now = Date.now()): boolean {
  return record?.state === 'active' && !recordLimitLasts(record, now);
}

/** The message is the due scheduled task that continues `record` (dev-bot's id: `scheduled-<task id>`). */
export function isContinuationMessage(
  record: LimitContinuation | null,
  message: IncomingMessage
): boolean {
  return Boolean(
    record?.taskId &&
    String(message.message_id ?? '') ===
      `${LIMIT_CONTINUATION.SCHEDULED_MESSAGE_PREFIX}${record.taskId}`
  );
}

/**
 * The owner's task or messages the plan limit refused, shared by both lanes in the state bucket
 * (LIMIT_CONTINUATION.KEY, types/limits.ts): either lane begins it when a limit refuses the owner (the worker's turn, or
 * a message: then it is only the queue); either lane queues the owner's messages while the limit lasts; the fast lane
 * cancels it ("✖️ Don't continue": the queue dropped, the caller removes the scheduled task); a lane that leaves it to a
 * scheduled task reserves the task in it; the worker claims it when it continues. Every change is a conditional write
 * (both lanes write it), so any order of them ends consistent. A record of another Claude token than this lane's
 * (ClaudeTokenIdentity) is read with its limit over: nothing waits for it.
 */
@injectable()
export class LimitContinuationStore {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(ClaudeTokenIdentity) private readonly token: ClaudeTokenIdentity,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('LimitContinuationStore');
  }

  /** The record, or null when there is none (or it cannot be read: nothing to continue). */
  public async read(): Promise<LimitContinuation | null> {
    const object = await this.store.getObject(LIMIT_CONTINUATION.KEY, {
      accessDeniedIsMissing: true,
    });
    return object ? this.parse(object.text) : null;
  }

  /** The record's limit belongs to another Claude token than this lane's: it is over here. */
  public otherToken(record: LimitContinuation | null): boolean {
    return this.token.otherToken(record);
  }

  /**
   * A stored record as this lane takes it: one of another Claude token (the owner replaced the token during the limit)
   * with its limit over now, so whatever waits for it goes now (its hash kept: it still tells the two apart).
   */
  private parse(text: string): LimitContinuation | null {
    const record = parse(text);
    if (!record || !this.token.otherToken(record)) return record;
    const now = Math.floor(Date.now() / MS_PER_SECOND);
    const over: LimitContinuation = {
      ...record,
      resetsAt: Math.min(record.resetsAt, now - 1),
      continueAt: Math.min(record.continueAt, now),
    };
    delete over.approximate;
    return over;
  }

  /**
   * A refusal of the owner's begins a continuation (`candidate`: a new active record; its token is set here). One that
   * is active already takes it in: a worker's refused task joins it (the queue and any scheduled task kept), refused
   * messages join its queue. Nothing begins while the limit's continuation is cancelled ("✖️ Don't continue").
   */
  public async begin(candidate: LimitContinuation): Promise<BeginOutcome> {
    let result: BeginOutcome = { outcome: 'full' };
    const fresh: LimitContinuation = {
      ...candidate,
      queue: candidate.queue.map(kept),
      ...(this.token.current ? { tokenHash: this.token.current } : {}),
    };
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      result = beginOutcome(text ? this.parse(text) : null, fresh);
      return 'record' in result ? JSON.stringify(result.record) : null;
    });
    const done = result as BeginOutcome;
    this.logger.info(
      'record' in done
        ? `continuation ${done.outcome}: ${done.record.queue.length} queued, ${done.record.queueOnly ? 'no task interrupted' : `a task after ${done.record.steps} step(s)`}`
        : `no continuation: ${done.outcome}`
    );
    return done;
  }

  /**
   * The owner's message kept for the continuation: the record after it, or null when none is active (none, cancelled,
   * already continued) or the queue is full. An active one whose limit is over takes it too: it goes with the rest.
   */
  public async enqueue(message: IncomingMessage): Promise<LimitContinuation | null> {
    let queued: LimitContinuation | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      queued = null;
      const record = text ? this.parse(text) : null;
      if (record?.state !== 'active' || record.queue.length >= LIMIT_CONTINUATION.QUEUE_MAX)
        return null;
      queued = { ...record, queue: [...record.queue, kept(message)] };
      return JSON.stringify(queued);
    });
    if (!queued) this.logger.info('message not queued: no continuation waits or its queue is full');
    return queued;
  }

  /**
   * The worker stops while the continuation is active: the id of the scheduled task that will continue it, recorded
   * before the task is written (`continueAt`: its time), so "✖️ Don't continue" finds it whichever comes first. Returns
   * the record after it, or null when none is active any more or it already has a task (then no task is written).
   */
  public async reserveTask(taskId: string, continueAt: number): Promise<LimitContinuation | null> {
    let reserved: LimitContinuation | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      reserved = null;
      const record = text ? this.parse(text) : null;
      if (record?.state !== 'active' || record.taskId) return null;
      reserved = { ...record, taskId, continueAt };
      return JSON.stringify(reserved);
    });
    return reserved;
  }

  /** The reserved task was not written: the active record without it again (a later run continues it itself). */
  public async releaseTask(taskId: string): Promise<void> {
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      const record = text ? this.parse(text) : null;
      if (record?.state !== 'active' || record.taskId !== taskId) return null;
      return JSON.stringify({ ...record, taskId: null });
    });
  }

  /** The scheduled task removed, as /scheduled's cancel removes one; a task already gone (sent, removed) is fine. */
  public async removeTask(taskId: string): Promise<void> {
    await this.scheduled.remove(taskId);
  }

  /**
   * The active continuation left to a one-off scheduled task (`task`): it starts a sleeping worker, which continues it.
   * "✖️ Don't continue" may come at any moment of it (the press marks the record cancelled and removes the task id it
   * finds there): the task's id goes into the record first (a conditional write: none once cancelled or when it has a
   * task already), then the task is written, then the record is read again and the task removed if it was cancelled
   * meanwhile. Whatever the order, a cancelled continuation ends with no task. Returns the task's id, or null when no
   * task was left; a task write that fails releases the id (the next worker run continues it itself) and throws.
   */
  public async scheduleTask(task: ContinuationTask): Promise<string | null> {
    const now = Date.now();
    const taskId = newTaskId(now, Math.random);
    if (!(await this.reserveTask(taskId, task.continueAt))) {
      this.logger.info('cancelled, continued or given a task before this one was written: no task');
      return null;
    }
    try {
      await this.scheduled.add({
        id: taskId,
        dueAt: isoSeconds(task.continueAt),
        timeZone: task.timeZone,
        text: task.text,
        createdAt: isoSeconds(Math.floor(now / MS_PER_SECOND)),
      });
    } catch (error) {
      // No task: the record without its id again, so the next worker run continues it itself
      await this.releaseTask(taskId).catch((release: unknown) =>
        this.logger.warn('limit continuation task not released', { error: release })
      );
      throw error;
    }
    const after = await this.read();
    if (after?.state !== 'active' || after.taskId !== taskId) {
      this.logger.info(`${after?.state ?? 'gone'} while its task was written: ${taskId} removed`);
      await this.removeTask(taskId).catch((removal: unknown) =>
        this.logger.warn('limit continuation task not removed', { error: removal })
      );
      return null;
    }
    this.logger.info(`continues by the scheduled task ${taskId} at ${isoSeconds(task.continueAt)}`);
    return taskId;
  }

  /**
   * The active continuation goes now (its limit is over): the id of the message that makes the worker continue it, its
   * scheduled task's (or a new one recorded for it, no task written); null when none is active.
   */
  public async dueTaskId(): Promise<string | null> {
    let taskId: string | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      taskId = null;
      const record = text ? this.parse(text) : null;
      if (record?.state !== 'active') return null;
      taskId = record.taskId ?? newTaskId(Date.now(), Math.random);
      return record.taskId ? null : JSON.stringify({ ...record, taskId });
    });
    return taskId;
  }

  /**
   * "✖️ Don't continue" (`resetsAt`: the limit of the button's line, when it names one): the active record cancelled and
   * its queue dropped in one conditional write, so a press, its retry, a stopping worker and a queued message never
   * write over each other, and only one press gets `cancelled`. The task id stays in the record: the caller removes
   * that task, and a task that comes anyway is known as the cancelled continuation's (both lanes drop it).
   */
  public async cancel(resetsAt?: number): Promise<CancelOutcome> {
    let result: CancelOutcome = { outcome: 'none' };
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      const record = text ? this.parse(text) : null;
      result = cancelOutcome(record, resetsAt);
      return result.outcome === 'cancelled'
        ? JSON.stringify({ ...result.record, state: 'cancelled', queue: [] })
        : null;
    });
    const done = result as CancelOutcome;
    this.logger.info(
      done.outcome === 'cancelled'
        ? `continuation cancelled, ${done.record.queue.length} queued dropped, task ${done.record.taskId ?? 'none'}`
        : `nothing cancelled: ${done.outcome}`
    );
    return done;
  }

  /**
   * The limit is over now (the simulated limit turned off, `/simlimit off`): a record whose limit still lasts gets a
   * reset just past, so what waits for it goes now. The worker's active continuation loses its scheduled task (the
   * running worker continues it itself); the fast lane's keeps its task, made due now (dev-bot sends it to the fast
   * lane, which answers it). A record already done, or with its limit over, is left as it is.
   */
  public async endLimit(now = Date.now()): Promise<void> {
    const nowSeconds = Math.floor(now / MS_PER_SECOND);
    let removed: string | null = null;
    let due: string | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      removed = null;
      due = null;
      const record = text ? this.parse(text) : null;
      if (!record || record.state === 'done' || record.resetsAt < nowSeconds) return null;
      const ended: LimitContinuation = {
        ...record,
        resetsAt: nowSeconds - 1,
        continueAt: nowSeconds,
      };
      delete ended.approximate;
      if (record.state === 'active' && record.taskId) {
        if (continuationLane(record) === 'fast-lane') due = record.taskId;
        else {
          removed = record.taskId;
          ended.taskId = null;
        }
      }
      return JSON.stringify(ended);
    });
    const removedTask = removed as string | null;
    const dueTask = due as string | null;
    if (removedTask) await this.removeTask(removedTask);
    if (dueTask) await this.scheduled.makeDue(dueTask, isoSeconds(nowSeconds));
    this.logger.info(
      `the limit ended now${removedTask ? `, the task ${removedTask} removed` : ''}${dueTask ? `, the task ${dueTask} due now` : ''}`
    );
  }

  /**
   * The task continues now: the active record marked done (its scheduled task removed, so it does not start the worker
   * again). Returns it as it was (with the queued messages), or null when none was active.
   */
  public async claim(): Promise<LimitContinuation | null> {
    let before: LimitContinuation | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      before = text ? this.parse(text) : null;
      if (before?.state !== 'active') {
        before = null;
        return null;
      }
      return JSON.stringify({ ...before, state: 'done', queue: [] });
    });
    const claimed = before as LimitContinuation | null;
    if (claimed?.taskId) await this.removeTask(claimed.taskId);
    return claimed;
  }
}

/** A message as the queue keeps it (a button press's data dropped). */
function kept(message: IncomingMessage): IncomingMessage {
  const copy: IncomingMessage = { ...message };
  delete copy.callback;
  return copy;
}

/** What beginning `candidate` finds in `record` (LimitContinuationStore.begin). */
function beginOutcome(
  record: LimitContinuation | null,
  candidate: LimitContinuation
): BeginOutcome {
  if (record?.state === 'cancelled' && recordLimitLasts(record)) return { outcome: 'cancelled' };
  if (record?.state !== 'active') return { outcome: 'started', record: candidate };
  if (!recordLimitLasts(record)) {
    // An earlier limit's continuation that never ran (a run killed after its reset): it waits for this limit now,
    // its messages first (its task, of the earlier reset, no longer names it)
    const both: LimitContinuation = {
      ...candidate,
      steps: Math.max(record.steps, candidate.steps),
      queue: [...record.queue, ...candidate.queue].slice(0, LIMIT_CONTINUATION.QUEUE_MAX),
    };
    const prompt = [record.prompt, candidate.prompt].filter(Boolean).join('\n');
    if (prompt) both.prompt = prompt;
    // The worker's (its work, or messages it refused) stays the worker's
    if (continuationLane(record) === 'worker') both.lane = 'worker';
    if (!(record.queueOnly && candidate.queueOnly)) delete both.queueOnly;
    return { outcome: 'started', record: both };
  }
  if (!candidate.queueOnly) {
    // The worker's refused task: the active continuation continues it (its queue and task kept)
    const joined: LimitContinuation = {
      ...record,
      // Its work continues only in the worker: the queue (of either lane) goes with it
      lane: 'worker',
      // The task's steps stay when Claude's own turn (none) joins it
      steps: Math.max(record.steps, candidate.steps),
      // Claude's own turns refused one after another: each one's notifications go again
      ...(candidate.prompt
        ? { prompt: [record.prompt, candidate.prompt].filter(Boolean).join('\n') }
        : {}),
    };
    delete joined.queueOnly;
    return { outcome: 'joined', record: joined };
  }
  const room = LIMIT_CONTINUATION.QUEUE_MAX - record.queue.length;
  if (room <= 0) return { outcome: 'full' };
  return {
    outcome: 'queued',
    record: { ...record, queue: [...record.queue, ...candidate.queue.slice(0, room)] },
  };
}

/** What a press of "✖️ Don't continue" for the limit resetting at `resetsAt` finds in `record`. */
function cancelOutcome(record: LimitContinuation | null, resetsAt?: number): CancelOutcome {
  // A button of an earlier limit's line: that continuation is over, the current one is not its to cancel
  if (!record || (Number.isFinite(resetsAt) && record.resetsAt !== resetsAt))
    return { outcome: 'none' };
  if (record.state === 'active') return { outcome: 'cancelled', record };
  return { outcome: record.state === 'cancelled' ? 'already-cancelled' : 'continued' };
}

/** A stored record, or null when it is not one (an unreadable object continues nothing). */
function parse(text: string): LimitContinuation | null {
  try {
    const value = JSON.parse(text) as LimitContinuation | null;
    return value && typeof value === 'object' && Array.isArray(value.queue) ? value : null;
  } catch {
    return null;
  }
}
