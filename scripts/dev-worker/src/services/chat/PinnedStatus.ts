import { inject, injectable } from '../../di/decorators';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { TelegramGate } from '../../core/TelegramGate';
import { Translator } from '../../i18n/Translator';
import { messageGone } from '../../utils/telegram/TelegramErrors';
import { OwnerTimeZone } from './OwnerTimeZone';

/** Debounce of scheduled status updates (STATUS_DEBOUNCE_MS overrides it: the integration tests shorten it). */
const SCHEDULE_DELAY_MS = 3000;

/** What the lane gives the pinned status: its text, and where the pinned message's id is kept. */
export interface PinnedStatusSource {
  body(options: { sleeping: boolean }): Promise<string>;
  messageId(): number | null;
  setMessageId(id: number | null): void;
  /** Save the id at once (a new message was pinned). */
  persist(): Promise<void>;
  /** No more scheduled updates (the lane is stopping). */
  stopping?(): boolean;
}

/**
 * The pinned status of the chat (both lanes): a message pinned at the top of the chat with the session's settings and
 * limits, edited in place (silently) when they change. Only a message that is gone or can no longer be edited (Telegram
 * says so) is replaced by a new pinned one; any other failure (flood control, a 5xx, a timeout) keeps the message and
 * the next update edits it. While Telegram asks to wait (TelegramGate) a redraw is not sent: one update follows the
 * pause and shows the newest text. Updates run one after another; a failed one is logged (best effort by nature).
 */
@injectable()
export class PinnedStatus {
  private readonly logger: Logger;
  private readonly scheduleDelayMs: number;
  private source: PinnedStatusSource | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** The update after Telegram's flood-control pause (one for any number of skipped redraws). */
  private afterPause: NodeJS.Timeout | null = null;
  private lastBody: string | null = null;
  private updating: Promise<void> = Promise.resolve();

  constructor(
    @inject(TelegramClient) private readonly telegram: TelegramClient,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(TelegramGate) private readonly gate: TelegramGate,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('PinnedStatus');
    this.scheduleDelayMs = config.number('STATUS_DEBOUNCE_MS', SCHEDULE_DELAY_MS);
  }

  /** The lane's source of the status (set once by the lane's root). */
  public configure(source: PinnedStatusSource): void {
    this.source = source;
  }

  public scheduleUpdate(): void {
    if (this.timer || this.source?.stopping?.()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.update();
    }, this.scheduleDelayMs);
    this.timer.unref?.();
  }

  /**
   * Edit the pinned status (or send and pin a new one). `sleeping`: the lane is stopping; `fresh` (`/status`): a new
   * message at the bottom of the chat, pinned instead of the old one.
   */
  public update({
    sleeping = false,
    fresh = false,
  }: { sleeping?: boolean; fresh?: boolean } = {}): Promise<void> {
    // Best effort by nature: a failed update is logged and counted, the next one repairs it
    this.updating = this.updating.then(async () => {
      await this.bestEffort.run(
        { reason: 'pinned status', service: 'Telegram', operation: 'pinnedStatus' },
        () => this.run(sleeping, fresh)
      );
    });
    return this.updating;
  }

  /**
   * Run `action` with the status updates held: an update asked for meanwhile runs once it is done (one already
   * running finishes first).
   */
  public async hold<T>(action: () => Promise<T>): Promise<T> {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    this.updating = this.updating.then(() => held);
    try {
      return await action();
    } finally {
      release();
    }
  }

  /** Drop a scheduled update (the lane is stopping and updates the status itself). */
  public cancelScheduled(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.afterPause) clearTimeout(this.afterPause);
    this.afterPause = null;
  }

  /** A redraw skipped while Telegram asks to wait: one update once the pause is over (it shows the newest text). */
  private afterTelegramPause(): void {
    if (this.afterPause || this.source?.stopping?.()) return;
    this.afterPause = setTimeout(() => {
      this.afterPause = null;
      void this.update();
    }, this.gate.pausedForMs() + this.scheduleDelayMs);
    this.afterPause.unref?.();
  }

  private async run(sleeping: boolean, fresh: boolean): Promise<void> {
    const source = this.source;
    if (!source) return;
    const body = await source.body({ sleeping });
    const current = source.messageId();
    if (fresh && current) {
      await this.telegram.unpin(current);
      source.setMessageId(null);
    }
    if (body === this.lastBody && source.messageId()) return;
    // A redraw while Telegram asks to wait: after the pause (the stop's and /status's own update wait it out)
    const redraw = !sleeping && !fresh;
    if (redraw && this.gate.pausedForMs()) {
      this.afterTelegramPause();
      return;
    }
    const time = this.zone.time(new Date(), { hour: '2-digit', minute: '2-digit' });
    const text = `${body}\n\n${this.i18n.t('status.updated', { time })}`;
    const id = source.messageId();
    if (id) {
      try {
        if (await this.telegram.edit(id, text, { redraw })) this.lastBody = body;
        else this.afterTelegramPause();
        return;
      } catch (error) {
        // Flood control, a 5xx, a timeout: the message stays, the next update edits it (no second pinned status)
        if (!messageGone(error)) throw error;
        // A message that is gone or can no longer be edited: a new one is sent and pinned instead
        this.logger.info('status message gone, sending a new one', { error });
      }
    }
    const sent = await this.telegram.send(text, { silent: true });
    if (!sent?.message_id) return;
    await this.telegram.pin(sent.message_id);
    this.lastBody = body;
    source.setMessageId(sent.message_id);
    await source.persist();
  }
}
