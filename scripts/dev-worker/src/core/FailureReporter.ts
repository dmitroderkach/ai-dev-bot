import { inject, injectable } from '../di/decorators';
import { FAILURES } from '../constants/failures';
import type { BestEffortFailure, CriticalFailure } from '../types/failures';
import { ChatNotifier } from './ChatNotifier';
import { Clock } from './Clock';
import type { Logger } from './Logger';
import { LoggerFactory } from './LoggerFactory';
import { Metrics } from './Metrics';

/**
 * The final-failure policy, one place for every process (plan: "Error policy"; owner's decision 2026-12-05):
 *
 * - critical: ERROR log with context, the `Errors` metric, and one chat line "⚠️ Не вдалося: <what> (<service>)";
 *   a repeat of the same what + service within FOLD_WINDOW_MS is folded into it (logged and counted only);
 * - best effort: WARN log with the reason and the metric; when the same service + operation fails
 *   DEGRADED_THRESHOLD times within DEGRADED_WINDOW_MS, one chat line that it works with interruptions;
 * - never through Telegram when Telegram is what failed; at most CHAT_LINES_PER_WINDOW chat lines per window;
 * - a chat line that cannot be sent is logged, never reported again (no loops).
 */
@injectable()
export class FailureReporter {
  private readonly logger: Logger;
  /** Critical what + service → when its chat line was sent. */
  private readonly folded = new Map<string, number>();
  /** Best-effort service + operation → failure times within the window, and when it was reported degraded. */
  private readonly bestEffort = new Map<string, { times: number[]; reportedAt?: number }>();
  /** Times of the chat lines sent (the global cap). */
  private chatLines: number[] = [];

  constructor(
    @inject(LoggerFactory) loggerFactory: LoggerFactory,
    @inject(Metrics) private readonly metrics: Metrics,
    @inject(ChatNotifier) private readonly chat: ChatNotifier,
    @inject(Clock) private readonly clock: Clock
  ) {
    this.logger = loggerFactory.create('FailureReporter');
  }

  /** A critical call failed for good: log, count and tell the owner once. */
  public async critical(failure: CriticalFailure): Promise<void> {
    this.logger.error(`failed: ${failure.what}`, {
      service: failure.service,
      operation: failure.operation,
      error: failure.error,
      ...failure.context,
    });
    this.metrics.countError(failure.service, failure.operation);
    const now = this.clock.now();
    const key = `${failure.service}\u0000${failure.what}`;
    const sentAt = this.folded.get(key);
    if (sentAt !== undefined && now - sentAt < FAILURES.FOLD_WINDOW_MS) return;
    this.folded.set(key, now);
    await this.toChat(failure.service, `⚠️ Не вдалося: ${failure.what} (${failure.service})`);
  }

  /**
   * A critical failure the caller has already told the owner about in its own words (e.g. the fast lane's fail-closed
   * line): logged and counted like a critical one, no second chat line.
   */
  public reported(failure: CriticalFailure): void {
    this.logger.error(`failed (the owner was told): ${failure.what}`, {
      service: failure.service,
      operation: failure.operation,
      error: failure.error,
      ...failure.context,
    });
    this.metrics.countError(failure.service, failure.operation);
  }

  /** A best-effort call failed: log and count; one "degraded" line when it keeps failing. */
  public async bestEffortFailed(failure: BestEffortFailure): Promise<void> {
    this.logger.warn(`best effort failed: ${failure.reason}`, {
      service: failure.service,
      operation: failure.operation,
      error: failure.error,
      ...failure.context,
    });
    this.metrics.countError(failure.service, failure.operation);
    const now = this.clock.now();
    const key = `${failure.service}\u0000${failure.operation}`;
    const entry = this.bestEffort.get(key) ?? { times: [] };
    entry.times = [...entry.times.filter((t) => now - t < FAILURES.DEGRADED_WINDOW_MS), now];
    this.bestEffort.set(key, entry);
    const recentlyReported =
      entry.reportedAt !== undefined && now - entry.reportedAt < FAILURES.DEGRADED_WINDOW_MS;
    if (entry.times.length < FAILURES.DEGRADED_THRESHOLD || recentlyReported) return;
    entry.reportedAt = now;
    await this.toChat(
      failure.service,
      `⚠️ Працює з перебоями: ${failure.reason} (${failure.service})`
    );
  }

  private async toChat(service: string, text: string): Promise<void> {
    if (service === FAILURES.TELEGRAM_SERVICE) return;
    const now = this.clock.now();
    this.chatLines = this.chatLines.filter((t) => now - t < FAILURES.FOLD_WINDOW_MS);
    if (this.chatLines.length >= FAILURES.CHAT_LINES_PER_WINDOW) {
      this.logger.warn('failure line not sent: too many in the window', { text });
      return;
    }
    this.chatLines.push(now);
    try {
      await this.chat.notify(text);
    } catch (error) {
      // The chat itself failed: the log line and the metric are the report (never reported through the chat again)
      this.logger.error('failure line not sent to the chat', { text, error });
      this.metrics.countError(FAILURES.TELEGRAM_SERVICE, 'notify');
    }
  }
}
