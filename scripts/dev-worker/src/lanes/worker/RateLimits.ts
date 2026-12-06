import { inject, injectable } from '../../di/decorators';
import { BestEffort } from '../../core/BestEffort';
import { LoggerFactory } from '../../core/LoggerFactory';
import type { Logger } from '../../core/Logger';
import { LIMIT_NAMES, WORKER } from '../../constants/worker';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/Chat';
import { OwnerTimeZone } from '../../services/OwnerTimeZone';
import { PinnedStatus } from '../../services/PinnedStatus';
import { WorkerState } from './WorkerState';

/** A plan window: utilization 0-1 and its reset (unix seconds). */
export interface PlanWindowState {
  utilization: number;
  resetsAt: number | null;
}

/** The SDK's `rate_limit_info`, as much of it as the worker reads. */
interface RateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  utilization?: number;
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }>;
}

/** Text of a turn refused by the plan limit (also recognised by Claude Code's own wording). */
export const LIMIT_TEXT_RE = /usage limit reached|hit your (?:\S+ )?limit/i;

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const PERCENT = 100;

/** "2h15m" / "40m" until a unix-seconds time. */
export function untilText(resetsAt: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((resetsAt * MS_PER_SECOND - now) / MS_PER_MINUTE));
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return hours ? `${hours}h${String(minutes % MINUTES_PER_HOUR).padStart(2, '0')}m` : `${minutes}m`;
}

/**
 * The Claude plan limits of the session: the windows of the last `rate_limit_event` (warned once at 80% and 90% of a
 * window), the limit that refused the last request (until its reset) and the texts the chat shows about them.
 */
@injectable()
export class RateLimits {
  private readonly logger: Logger;
  /** Plan windows from the last `rate_limit_event`: { five_hour, seven_day, … }. */
  public readonly windows: Record<string, PlanWindowState> = {};
  /** The plan limit that refused the last request; null once a request passes again. */
  private block: { type: string | null; resetsAt: number | null } | null = null;
  /** Warnings already sent: `<window>:<resetsAt>:<step>`. */
  private readonly warnings = new Set<string>();

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(Chat) private readonly chat: Chat,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('RateLimits');
  }

  public limitName(type: string | null | undefined): string {
    const key = type ? LIMIT_NAMES[type as keyof typeof LIMIT_NAMES] : undefined;
    if (key) return this.i18n.t(key);
    return type ?? this.i18n.t('worker.limitPlan');
  }

  /** "resets Fri 21:40 (in 2h15m)" for a reset time, in the owner's time zone. */
  public resetText(resetsAt: number | null | undefined): string {
    if (!resetsAt) return this.i18n.t('worker.resetUnknown');
    const when = new Date(resetsAt * MS_PER_SECOND).toLocaleString(this.i18n.locale, {
      timeZone: this.zone.get(),
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
    return this.i18n.t('worker.resetsAt', { when, until: untilText(resetsAt) });
  }

  /** "Fri 21:00" in the owner's time zone. */
  public weekdayTimeText(resetsAt: number): string {
    return new Date(resetsAt * MS_PER_SECOND)
      .toLocaleString('en-GB', {
        timeZone: this.zone.get(),
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
      .replace(',', '');
  }

  /** Remember the windows of a `rate_limit_event`, whether the plan refused the request, and warn at 80% / 90%. */
  public onRateLimit(info: RateLimitInfo = {}): void {
    this.pinned.scheduleUpdate();
    const windows =
      info.unifiedWindows ?? (info.rateLimitType ? { [info.rateLimitType]: info } : {});
    for (const [name, window] of Object.entries(windows)) {
      if (typeof window?.utilization !== 'number') continue;
      this.windows[name] = { utilization: window.utilization, resetsAt: window.resetsAt ?? null };
      const step = WORKER.LIMIT_WARNING_STEPS.filter(
        (s) => (window.utilization as number) >= s
      ).pop();
      const key = `${name}:${window.resetsAt}:${step}`;
      if (step && info.status !== 'rejected' && !this.warnings.has(key)) {
        this.warnings.add(key);
        void this.bestEffort.run(
          { reason: 'limit warning', service: 'Telegram', operation: 'sendMessage' },
          () =>
            this.chat.say(
              this.i18n.t('worker.limitWarning', {
                percent: Math.round(window.utilization! * PERCENT),
                limit: this.limitName(name),
                reset: this.resetText(window.resetsAt),
              }),
              { silent: true }
            )
        );
      }
    }
    if (info.status === 'rejected') {
      this.block = { type: info.rateLimitType ?? null, resetsAt: info.resetsAt ?? null };
    } else if (info.status) {
      this.block = null;
    }
  }

  /** The message of a turn refused by the plan limit. */
  public limitMessage(): string {
    const block = this.block ?? { type: null, resetsAt: null };
    return this.i18n.t('worker.limitReached', {
      limit: block.type ? ` (${this.limitName(block.type)})` : '',
      reset: this.resetText(block.resetsAt),
    });
  }

  /** The limit is still in force: true until its reset time has passed. */
  public limitInForce(): boolean {
    if (!this.block) return false;
    if (this.block.resetsAt && this.block.resetsAt * MS_PER_SECOND <= Date.now()) {
      this.block = null;
      return false;
    }
    return true;
  }

  /**
   * Plan windows: from the session's last `rate_limit_event`; before the first answer of this run, from the SDK's
   * /usage data (none when the token has no profile scope).
   */
  public async planWindows(): Promise<Record<string, PlanWindowState>> {
    if (this.windows.five_hour || this.windows.seven_day) return this.windows;
    const usage = (await this.bestEffort.run(
      { reason: 'plan usage', service: 'Claude', operation: 'usage' },
      async () =>
        this.state.session?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
          skipBehaviors: true,
        })
    )) as
      { rate_limits?: Record<string, { utilization?: number; resets_at?: string }> } | undefined;
    const windows: Record<string, PlanWindowState> = {};
    for (const name of ['five_hour', 'seven_day']) {
      const window = usage?.rate_limits?.[name];
      if (typeof window?.utilization === 'number') {
        windows[name] = {
          utilization: window.utilization / PERCENT,
          resetsAt: window.resets_at ? Date.parse(window.resets_at) / MS_PER_SECOND : null,
        };
      }
    }
    if (!Object.keys(windows).length) this.logger.debug('no plan windows yet');
    return windows;
  }
}
