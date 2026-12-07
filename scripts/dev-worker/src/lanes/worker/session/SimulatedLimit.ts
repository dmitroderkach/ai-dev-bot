import { inject, injectable } from '../../../di/decorators';
import { LIMIT_SIMULATION } from '../../../constants/limits';
import type { Logger } from '../../../core/Logger';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { AnthropicTokenProxy } from '../../../services/AnthropicTokenProxy';
import { Chat } from '../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { LimitContinuationStore } from '../../../services/limits/LimitContinuationStore';
import { SimulatedLimitState } from '../../../services/limits/SimulatedLimitState';
import { parseSimulatedLimit } from '../../../utils/claude/SimulatedLimits';
import { InterruptedTask } from '../turns/InterruptedTask';
import { RateLimits } from '../turns/RateLimits';

const MS_PER_SECOND = 1000;

/**
 * The worker's `/simlimit 5h|week [minutes]` / `/simlimit off` (the template's own stack only: LIMIT_SIMULATION,
 * docs/DEV_WORKER.md "Testing the limit handling"): the token proxies of both lanes answer Claude Code's model requests
 * as the real plan limit does until the simulated reset, so the limit handling runs live (the worker's turns, its
 * subagents', the fast lane's). The window is kept in the state bucket (SimulatedLimitState), so a worker started
 * before the reset still refuses and the fast lane refuses too. `/simlimit off` also ends the limit both lanes remember
 * (this worker's, the fast lane's when it reads its copy off, the continuation record's): the next message goes to
 * Claude at once, and a continuation waiting for the simulated reset goes now.
 */
@injectable()
export class SimulatedLimit {
  private readonly logger: Logger;

  constructor(
    @inject(AnthropicTokenProxy) private readonly proxy: AnthropicTokenProxy,
    @inject(SimulatedLimitState) private readonly state: SimulatedLimitState,
    @inject(RateLimits) private readonly limits: RateLimits,
    @inject(InterruptedTask) private readonly interrupted: InterruptedTask,
    @inject(LimitContinuationStore) private readonly continuation: LimitContinuationStore,
    @inject(Chat) private readonly chat: Chat,
    @inject(ClaudeLimitText) private readonly text: ClaudeLimitText,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('SimulatedLimit');
  }

  /** This stack has the simulation (the template's own): only then is `/simlimit` a command of the worker. */
  public get enabled(): boolean {
    return this.state.enabled;
  }

  /** `/simlimit …`: start or end the simulated limit, one line in the chat. */
  public async command(argument: string | undefined, now = Date.now()): Promise<void> {
    const command = parseSimulatedLimit(argument, now);
    if (command.kind === 'usage') {
      await this.chat.say(
        this.i18n.t('commands.simlimitUsage', { minutes: LIMIT_SIMULATION.DEFAULT_MINUTES })
      );
      return;
    }
    if (command.kind === 'off') {
      await this.off(now);
      await this.chat.say(this.i18n.t('commands.simlimitOff'));
      return;
    }
    const { limit, minutes } = command;
    await this.state.save(limit);
    this.logger.info(`simulated ${limit.claim} limit until ${limit.resetsAt}`);
    await this.chat.say(
      this.i18n.t('commands.simlimitOn', {
        window: this.text.limitName(limit.claim),
        until: this.zone.time(new Date(limit.resetsAt * MS_PER_SECOND), {
          hour: '2-digit',
          minute: '2-digit',
        }),
        minutes,
        note: this.proxy.started ? '' : this.i18n.t('commands.simlimitProxyOff'),
      })
    );
  }

  /**
   * The simulated window ends: both copies off (the fast lane forgets its remembered limit when it reads its copy),
   * this worker forgets its own, the continuation record's limit ends now, and a continuation waiting for it goes at
   * once (in-process).
   */
  private async off(now: number): Promise<void> {
    await this.state.save(null);
    this.limits.onRateLimit({ status: 'allowed' });
    await this.continuation.endLimit(now);
    await this.interrupted.load();
    this.logger.info('simulated limit off');
  }
}
