import { inject, injectable } from '../di/decorators';
import { FAILURES } from '../constants/failures';
import { TELEGRAM } from '../constants/telegram';
import { Translator } from '../i18n/Translator';
import { telegramUnavailable } from '../utils/telegram/TelegramErrors';
import { ChatNotifier } from './ChatNotifier';
import { Clock } from './Clock';
import type { Logger } from './Logger';
import { LoggerFactory } from './LoggerFactory';
import { Metrics } from './Metrics';
import { TelegramGate } from './TelegramGate';

const MS_PER_MINUTE = 60_000;

/**
 * A Telegram outage told honestly, once (owner, 2026-12-07: Telegram answered 502 and timed out, and the worker then
 * said three times that it failed to process a message of the Claude session): every failure caused by Telegram being
 * unavailable is counted (FailureReporter), a final answer Telegram did not take is kept (at most HELD_ANSWERS_MAX, the
 * oldest dropped beyond), and once Telegram answers a call again one line says Telegram was unavailable, for how long
 * and how much failed meanwhile, followed by the kept answers.
 */
@injectable()
export class TelegramOutage {
  private readonly logger: Logger;
  private failures = 0;
  private since: number | null = null;
  private held: string[] = [];
  private dropped = 0;
  private reporting: Promise<void> = Promise.resolve();

  constructor(
    @inject(TelegramGate) private readonly gate: TelegramGate,
    @inject(ChatNotifier) private readonly chat: ChatNotifier,
    @inject(Clock) private readonly clock: Clock,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Metrics) private readonly metrics: Metrics,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('TelegramOutage');
    gate.onRecovered(() => this.schedule());
  }

  /** A failure caused by Telegram being unavailable: counted, told in one line once it answers again. */
  public count(): void {
    this.failures++;
    this.opened();
  }

  /** A final answer Telegram did not take: sent once it answers again. */
  public hold(text: string): void {
    this.held.push(text);
    if (this.held.length > TELEGRAM.HELD_ANSWERS_MAX) {
      this.held.shift();
      this.dropped++;
    }
    this.opened();
  }

  /** Answers still waiting for Telegram. */
  public get pending(): number {
    return this.held.length;
  }

  /** Resolves when the report in progress (if any) is done. */
  public settled(): Promise<void> {
    return this.reporting;
  }

  private opened(): void {
    this.since ??= this.gate.outageSince ?? this.clock.now();
    // Telegram has answered another call meanwhile: the outage is over already
    if (this.gate.outageSince === null) this.schedule();
  }

  private schedule(): void {
    this.reporting = this.reporting.then(() => this.report());
  }

  /** The outage line and the kept answers; what cannot go out yet waits for the next recovery. */
  private async report(): Promise<void> {
    if (!this.failures && !this.held.length && !this.dropped) return;
    const now = this.clock.now();
    const since = this.since ?? now;
    const failures = this.failures;
    const dropped = this.dropped;
    const held = this.held.splice(0);
    this.failures = 0;
    this.dropped = 0;
    this.since = null;
    const minutes = Math.max(1, Math.ceil((now - since) / MS_PER_MINUTE));
    const line = [
      // A kept answer is a failure too (counted even when only kept again after a second outage)
      this.i18n.t('failure.telegramOutage', {
        minutes,
        count: Math.max(failures, held.length + dropped),
      }),
      held.length ? this.i18n.t('failure.telegramHeld', { count: held.length }) : '',
      dropped ? this.i18n.t('failure.telegramDropped', { count: dropped }) : '',
    ].join('');
    let told = false;
    let sent = 0;
    try {
      await this.chat.notify(line);
      told = true;
      for (const text of held) {
        await this.chat.notify(text);
        sent++;
      }
      this.logger.info('Telegram outage told', { minutes, failures, held: held.length, dropped });
    } catch (error) {
      const unsent = held.slice(sent);
      if (telegramUnavailable(error)) {
        // Unavailable again: the next recovery tells it (the line again, with what is still kept)
        if (!told) {
          this.failures += failures;
          this.dropped += dropped;
        }
        this.since ??= since;
        this.held.unshift(...unsent);
        this.logger.warn('Telegram outage line not sent: unavailable again', { error });
        return;
      }
      this.logger.error('answers kept for Telegram not sent', { error, unsent: unsent.length });
      this.metrics.countError(FAILURES.TELEGRAM_SERVICE, 'heldAnswers');
    }
  }
}
