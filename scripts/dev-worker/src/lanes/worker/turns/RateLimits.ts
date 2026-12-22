import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { WORKER } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../services/chat/PinnedStatus';
import {
  effectiveReset,
  mergeLimits,
  parseLimitText,
  type ClaudeLimit,
  type RateLimitInfo,
} from '../../../utils/claude/ClaudeLimits';
import { shareText } from '../../../utils/Percent';
import { currentWindows, type PlanWindow } from '../../../utils/state/StatusView';
import { WorkerState } from '../session/WorkerState';

const MS_PER_SECOND = 1000;
const MS_PER_DAY = 86_400_000;
const SECONDS_PER_MINUTE = 60;
const PERCENT = 100;

/**
 * The Claude plan limits of the session: the windows of the last `rate_limit_event` (warned once at 80% and 90% of a
 * window), the limit that refused the last request (until its reset: from the event, else from Claude Code's refusal
 * text) and the line the chat shows about it. While it lasts the worker sleeps after the idle time even with background
 * tasks running (they could only wake Claude to be refused again): `limitedSince` starts that countdown.
 */
@injectable()
export class RateLimits {
  private readonly logger: Logger;
  private readonly idleSeconds: number;
  private readonly idleMinutes: number;
  /** Plan windows from the last `rate_limit_event`: { five_hour, seven_day, … }; read them through planWindows. */
  public readonly windows: Record<string, PlanWindow> = {};
  /** The plan limit that refused the last request; null once a request passes again or its reset has passed. */
  private block: ClaudeLimit | null = null;
  /** When the first turn refused by the current limit ended (the idle countdown under the limit starts there). */
  private refusedSince: number | null = null;
  /** The limit already announced in the chat (`<window>:<reset>`): later refusals of it stay quiet. */
  private announced: string | null = null;
  /** Warnings already sent: `<window>:<resetsAt>:<step>`. */
  private readonly warnings = new Set<string>();
  private resetTimer: NodeJS.Timeout | undefined;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(Chat) private readonly chat: Chat,
    @inject(PinnedStatus) private readonly pinned: PinnedStatus,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(ClaudeLimitText) private readonly text: ClaudeLimitText,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Config) config: Config,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('RateLimits');
    this.idleSeconds = config.number('IDLE_TIMEOUT_SECONDS', WORKER.IDLE_TIMEOUT_SECONDS);
    this.idleMinutes = Math.ceil(this.idleSeconds / SECONDS_PER_MINUTE);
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

  /**
   * The pinned status again right after the next reset: until a request tells the new window's use, it must not keep
   * showing the old one's.
   */
  private redrawAtReset(): void {
    clearTimeout(this.resetTimer);
    const now = Date.now();
    const resets = Object.values(this.windows)
      .map((window) => (window.resetsAt ?? 0) * MS_PER_SECOND)
      .filter((reset) => reset > now);
    if (!resets.length) return;
    this.resetTimer = setTimeout(
      () => {
        this.pinned.scheduleUpdate();
        this.redrawAtReset();
      },
      // A timer longer than setTimeout takes (~24 days; a monthly window) would fire at once: a day at a time
      Math.min(...resets, now + MS_PER_DAY) - now
    );
    this.resetTimer.unref?.();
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
                percent: shareText(window.utilization),
                limit: this.text.limitName(name),
                reset: this.text.resetText(window.resetsAt),
              }),
              { silent: true }
            )
        );
      }
    }
    this.redrawAtReset();
    if (info.status === 'rejected') {
      // The exact reset of the event (or of the refused request's synthetic message) replaces one read from the text
      this.block = mergeLimits(
        { type: info.rateLimitType ?? null, resetsAt: info.resetsAt ?? null },
        this.block
      );
    } else if (info.status) {
      this.clear();
    }
  }

  /**
   * A turn ended refused by the plan limit (`text`: its refusal text): what the event did not say is read from the
   * text, the idle countdown under the limit starts (once), and whether the chat still has to hear about this limit
   * (true once per limit: the next refusals, e.g. of turns a background task's notification starts, stay quiet).
   */
  public onRefusedTurn(text: string): boolean {
    this.block = mergeLimits(this.block, parseLimitText(text));
    this.refusedSince ??= Date.now();
    const key = `${this.block.type}:${this.block.resetsAt}`;
    if (this.announced === key) return false;
    this.announced = key;
    return true;
  }

  /**
   * The line of a request the plan limit refused: the window, its reset in the owner's zone, and, with background
   * tasks running and the reset later than the idle time, that the worker sleeps then and they stop with it.
   */
  public limitMessage(): string {
    return `${this.text.refusedLine(this.block)}${this.sleepNotice()}`;
  }

  /**
   * With background tasks running and the limit lasting past the idle time (an unknown reset counts as later): the
   * worker sleeps after the idle time and they stop with it; the owner's next message after the reset starts it again,
   * or, with the refused work continuing by itself (`continuing`), the continuation does. Else nothing: the limit
   * resets before the worker could sleep.
   */
  public sleepNotice({ continuing = false }: { continuing?: boolean } = {}): string {
    const count = this.state.backgroundTasks.size;
    if (!count || !this.sleepsBeforeReset()) return '';
    return this.i18n.t(continuing ? 'worker.limitSleepContinuing' : 'worker.limitSleep', {
      minutes: this.idleMinutes,
      count,
    });
  }

  /** The limit outlasts the idle time from now (the worker would sleep under it); true with no known reset. */
  private sleepsBeforeReset(): boolean {
    const reset = effectiveReset(this.block);
    return reset === null || reset * MS_PER_SECOND > Date.now() + this.idleSeconds * MS_PER_SECOND;
  }

  /** The limit that refused the last request while it is in force (its window and reset), else null. */
  public current(): ClaudeLimit | null {
    return this.limitInForce() ? this.block : null;
  }

  /**
   * A limit this run did not see refuse anything (the continuation record of an earlier run says it lasts): in force
   * until its reset, so the owner's messages are not sent to Claude only to be refused.
   */
  public restore(limit: ClaudeLimit): void {
    this.block = mergeLimits(this.block, limit);
  }

  /** The limit is still in force: true until its reset (with the margin of a reset read from the text) has passed. */
  public limitInForce(): boolean {
    if (!this.block) return false;
    const reset = effectiveReset(this.block);
    if (reset && reset * MS_PER_SECOND <= Date.now()) {
      this.logger.info('the plan limit has reset');
      this.clear();
      return false;
    }
    return true;
  }

  /** While a limit that refused a turn is in force: when that turn ended (the idle countdown's start); else null. */
  public limitedSince(): number | null {
    return this.limitInForce() ? this.refusedSince : null;
  }

  private clear(): void {
    this.block = null;
    this.refusedSince = null;
    this.announced = null;
  }

  /**
   * Plan windows not reset yet: from the session's last `rate_limit_event`; without one (before the first answer of this
   * run, or once they have reset), from the SDK's /usage data (none when the token has no profile scope).
   */
  public async planWindows(): Promise<Record<string, PlanWindow>> {
    const known = currentWindows(this.windows);
    if (known.five_hour || known.seven_day) return known;
    const usage = (await this.bestEffort.run(
      { reason: 'plan usage', service: 'Claude', operation: 'usage' },
      async () =>
        this.state.session?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
          skipBehaviors: true,
        })
    )) as
      { rate_limits?: Record<string, { utilization?: number; resets_at?: string }> } | undefined;
    const windows: Record<string, PlanWindow> = {};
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
    return currentWindows(windows);
  }
}
