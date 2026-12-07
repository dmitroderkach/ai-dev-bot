import { inject, injectable } from '../di/decorators';
import { TELEGRAM } from '../constants/telegram';
import { Clock } from './Clock';

/**
 * Telegram as this process sees it, shared by every Telegram call of the lane (TelegramClient keeps it up to date):
 *
 * - the flood-control pause: Telegram answered 429 with `retry_after`, so no call goes out before that time (a call
 *   that must reach the chat waits, a redraw is skipped);
 * - the longest a call may wait for it: RATE_LIMIT_MAX_WAIT_MS, and never past the lane's deadline (the fast lane's
 *   invocation);
 * - an outage: from a call that failed for good because Telegram was unavailable to the next call it answers; the
 *   listeners hear when it ends (TelegramOutage tells the owner then).
 */
@injectable()
export class TelegramGate {
  private pausedUntil = 0;
  private deadline: number | null = null;
  private downSince: number | null = null;
  private readonly recoveredListeners: ((since: number) => void)[] = [];

  constructor(@inject(Clock) private readonly clock: Clock) {}

  /** Telegram asked to wait `ms` (a 429's retry_after): no call before then. */
  public pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + Math.max(0, ms));
  }

  /** How long Telegram still asks to wait (0: calls may go). */
  public pausedForMs(): number {
    return Math.max(0, this.pausedUntil - this.clock.now());
  }

  /** The lane's deadline (ms since the epoch; null: none): a call never waits past it. */
  public setDeadline(at: number | null): void {
    this.deadline = at;
  }

  /** The longest a call may wait for Telegram now. */
  public maxWaitMs(): number {
    const left = this.deadline === null ? Infinity : this.deadline - this.clock.now();
    return Math.max(0, Math.min(TELEGRAM.RATE_LIMIT_MAX_WAIT_MS, left));
  }

  /** Wait out the pause; false (at once, no wait) when it lasts longer than a call may wait. */
  public async waitOpen(): Promise<boolean> {
    const pausedMs = this.pausedForMs();
    if (!pausedMs) return true;
    if (pausedMs > this.maxWaitMs()) return false;
    await this.clock.sleep(pausedMs);
    return true;
  }

  /** A call failed for good because Telegram was unavailable: an outage, unless one is already open. */
  public failed(): void {
    this.downSince ??= this.clock.now();
  }

  /** Since when Telegram has been unavailable (null: it answers). */
  public get outageSince(): number | null {
    return this.downSince;
  }

  /** Telegram answered a call: an open outage ends, its listeners hear when it began. */
  public answered(): void {
    const since = this.downSince;
    if (since === null) return;
    this.downSince = null;
    for (const listener of this.recoveredListeners) listener(since);
  }

  /** Call `listener` whenever an outage ends. */
  public onRecovered(listener: (since: number) => void): void {
    this.recoveredListeners.push(listener);
  }
}
