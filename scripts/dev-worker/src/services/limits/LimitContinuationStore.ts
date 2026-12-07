import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { LIMIT_CONTINUATION } from '../../constants/limits';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import type { IncomingMessage } from '../../types/chat';
import type { CancelOutcome, LimitContinuation } from '../../types/limits';
import { effectiveReset, type ClaudeLimit } from '../../utils/claude/ClaudeLimits';
import { ScheduledTaskStore } from '../schedule/ScheduledTaskStore';

const MS_PER_SECOND = 1000;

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
 * The owner's task the plan limit interrupted, shared by both lanes in the state bucket (LIMIT_CONTINUATION.KEY,
 * types/limits.ts): the worker writes it when a limit refuses the owner's turn; either lane queues the owner's
 * messages while the limit lasts; the fast lane cancels it ("✖️ Don't continue": the queue dropped, the caller removes
 * the scheduled task); a stopping worker reserves its scheduled task in it; the worker claims it when the task
 * continues. Every change is a conditional write (both lanes write it), so any order of them ends consistent.
 */
@injectable()
export class LimitContinuationStore {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(ScheduledTaskStore) private readonly scheduled: ScheduledTaskStore,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('LimitContinuationStore');
  }

  /** The record, or null when there is none (or it cannot be read: nothing to continue). */
  public async read(): Promise<LimitContinuation | null> {
    const object = await this.store.getObject(LIMIT_CONTINUATION.KEY, {
      accessDeniedIsMissing: true,
    });
    return object ? parse(object.text) : null;
  }

  /** A new record (it replaces one that ran or was cancelled). */
  public async save(record: LimitContinuation): Promise<void> {
    await this.store.putJson(LIMIT_CONTINUATION.KEY, record);
  }

  /**
   * The owner's message kept for the continuation: the record after it, or null when nothing is queueing (no active
   * record, or its limit is over) or the queue is full.
   */
  public async enqueue(message: IncomingMessage): Promise<LimitContinuation | null> {
    let queued: LimitContinuation | null = null;
    const kept: IncomingMessage = { ...message };
    delete kept.callback;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      queued = null;
      const record = text ? parse(text) : null;
      if (!record || !queueing(record) || record.queue.length >= LIMIT_CONTINUATION.QUEUE_MAX)
        return null;
      queued = { ...record, queue: [...record.queue, kept] };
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
      const record = text ? parse(text) : null;
      if (record?.state !== 'active' || record.taskId) return null;
      reserved = { ...record, taskId, continueAt };
      return JSON.stringify(reserved);
    });
    return reserved;
  }

  /** The reserved task was not written: the active record without it again (a later run continues it itself). */
  public async releaseTask(taskId: string): Promise<void> {
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      const record = text ? parse(text) : null;
      if (record?.state !== 'active' || record.taskId !== taskId) return null;
      return JSON.stringify({ ...record, taskId: null });
    });
  }

  /** The scheduled task removed, as /scheduled's cancel removes one; a task already gone (sent, removed) is fine. */
  public async removeTask(taskId: string): Promise<void> {
    await this.scheduled.remove(taskId);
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
      const record = text ? parse(text) : null;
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
   * The task continues now: the active record marked done (its scheduled task removed, so it does not start the worker
   * again). Returns it as it was (with the queued messages), or null when none was active.
   */
  public async claim(): Promise<LimitContinuation | null> {
    let before: LimitContinuation | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      before = text ? parse(text) : null;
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
