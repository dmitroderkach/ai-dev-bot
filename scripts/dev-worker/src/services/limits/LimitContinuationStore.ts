import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { LIMIT_CONTINUATION } from '../../constants/limits';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import type { IncomingMessage } from '../../types/chat';
import type { LimitContinuation } from '../../types/limits';
import { effectiveReset, type ClaudeLimit } from '../../utils/claude/ClaudeLimits';
import { scheduledKey } from '../../utils/schedule/ScheduledRecords';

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
 * messages while the limit lasts and cancels it ("✖️ Don't continue": the scheduled task removed, the queue dropped);
 * the worker claims it when the task continues. Every change is a conditional write (both lanes write it).
 */
@injectable()
export class LimitContinuationStore {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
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
   * The worker stops while the continuation is active: the scheduled task that continues it instead (`continueAt`: its
   * time). Returns the record after it, or null when none is active any more or it already has a task.
   */
  public async attachTask(taskId: string, continueAt: number): Promise<LimitContinuation | null> {
    let attached: LimitContinuation | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      attached = null;
      const record = text ? parse(text) : null;
      if (record?.state !== 'active' || record.taskId) return null;
      attached = { ...record, taskId, continueAt };
      return JSON.stringify(attached);
    });
    return attached;
  }

  /**
   * "✖️ Don't continue": the active record cancelled, its queue dropped and its scheduled task removed. Returns the record
   * as it was, or null when none was active.
   */
  public async cancel(): Promise<LimitContinuation | null> {
    const before = await this.finish('cancelled');
    if (before) this.logger.info(`continuation cancelled, ${before.queue.length} queued dropped`);
    return before;
  }

  /**
   * The task continues now: the active record marked done (its scheduled task removed, so it does not start the worker
   * again). Returns it as it was (with the queued messages), or null when none was active.
   */
  public async claim(): Promise<LimitContinuation | null> {
    return this.finish('done');
  }

  private async finish(state: 'cancelled' | 'done'): Promise<LimitContinuation | null> {
    let before: LimitContinuation | null = null;
    await this.store.update(LIMIT_CONTINUATION.KEY, (text) => {
      before = text ? parse(text) : null;
      if (before?.state !== 'active') {
        before = null;
        return null;
      }
      return JSON.stringify({ ...before, state, queue: [] });
    });
    const finished = before as LimitContinuation | null;
    if (finished?.taskId) await this.store.delete(scheduledKey(finished.taskId));
    return finished;
  }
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
