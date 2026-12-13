import { inject, injectable } from '../../../di/decorators';
import { Config } from '../../../core/Config';
import { WORKER } from '../../../constants/worker';

const MS_PER_SECOND = 1000;

/**
 * The worker on a server billed by the started hour (the Hetzner backend: BILLED_SINCE, unix seconds, the run's claim
 * a moment before the server's creation). Its idle stop and /down leave the server up, asleep, until PARK_LEAD_SECONDS
 * before the end of the billed hour (hetzner_host.py parks it: the hour is paid either way, and a message meanwhile
 * wakes the worker on it). A stop within the last PARK_LEAD_SECONDS of an hour is not held. Elsewhere (ECS) nothing is
 * held. The server's own deletion is dev-bot's, timed by the Hetzner API's creation time (docs/DEV_WORKER.md, "Parked on
 * its server").
 */
@injectable()
export class ServerHold {
  private readonly billedSinceMs: number;

  constructor(@inject(Config) config: Config) {
    this.billedSinceMs = config.number('BILLED_SINCE', 0) * MS_PER_SECOND;
  }

  /** When a worker stopping at `now` (ms) leaves its server (ms), or null when the server is not held. */
  public until(now: number): number | null {
    if (this.billedSinceMs <= 0) return null;
    const hourMs = WORKER.BILLING_HOUR_SECONDS * MS_PER_SECOND;
    const hours = Math.max(1, Math.ceil((now - this.billedSinceMs) / hourMs));
    const until = this.billedSinceMs + hours * hourMs - WORKER.PARK_LEAD_SECONDS * MS_PER_SECOND;
    return now < until ? until : null;
  }
}
