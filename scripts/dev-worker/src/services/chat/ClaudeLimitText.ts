import { inject, injectable } from '../../di/decorators';
import { CLAUDE_LIMITS } from '../../constants/limits';
import { Translator } from '../../i18n/Translator';
import { untilText, type ClaudeLimit } from '../../utils/claude/ClaudeLimits';
import { OwnerTimeZone } from './OwnerTimeZone';

const MS_PER_SECOND = 1000;

/**
 * The chat's texts about Claude's plan limits, the same in both lanes: a window's name, its reset in the owner's time
 * zone with the time left, and the line of a request the limit refused ("⛔ Claude limit reached (5-hour), resets Mon
 * 02:00 (in 49m). …"), in the chat language.
 */
@injectable()
export class ClaudeLimitText {
  constructor(
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** A window's name ("5-hour", "weekly"); an unknown one as the SDK calls it, none as the plan. */
  public limitName(type: string | null | undefined): string {
    const key = type ? CLAUDE_LIMITS.NAMES[type as keyof typeof CLAUDE_LIMITS.NAMES] : undefined;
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

  /**
   * The line of a request the limit refused: the window (when known), the reset, the bot's commands still work; "write
   * after that" unless the interrupted task continues by itself (`continuing`: its own line says when).
   */
  public refusedLine(
    limit: ClaudeLimit | null | undefined,
    { continuing = false }: { continuing?: boolean } = {}
  ): string {
    const type = limit?.type ?? null;
    return this.i18n.t(continuing ? 'worker.limitReachedContinuing' : 'worker.limitReached', {
      limit: type ? ` (${this.limitName(type)})` : '',
      reset: this.resetText(limit?.resetsAt),
    });
  }

  /** A time in the owner's zone: "14:05" today there, "Thu 08:01" on another day. */
  public atText(at: number): string {
    const zone = this.zone.get();
    const day = (ms: number) => new Date(ms).toLocaleDateString('en-CA', { timeZone: zone });
    const ms = at * MS_PER_SECOND;
    return new Date(ms).toLocaleString(this.i18n.locale, {
      timeZone: zone,
      ...(day(ms) === day(Date.now()) ? {} : { weekday: 'short' }),
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  /**
   * "⏯ The task stopped after 3 steps; it continues by itself after the reset (at 02:00). …" (no steps: the request goes
   * to Claude then). `resetsAt`: the limit's reset (unix seconds).
   */
  public continueLine(steps: number, resetsAt: number): string {
    const at = this.atText(resetsAt);
    return steps > 0
      ? this.i18n.plural('worker.limitContinueSteps', steps, { at })
      : this.i18n.t('worker.limitContinueRequest', { at });
  }

  /** "📥 Queued: it goes to Claude at 02:01." */
  public queuedLine(continueAt: number): string {
    return this.i18n.t('worker.limitQueued', { at: this.atText(continueAt) });
  }

  /** The answer to "✖️ Don't continue": the task will not continue, the queued messages are dropped. */
  public cancelledLine(dropped: number): string {
    return dropped
      ? this.i18n.plural('worker.limitCancelledQueued', dropped)
      : this.i18n.t('worker.limitCancelled');
  }
}
