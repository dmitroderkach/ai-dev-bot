import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { LIMIT_SIMULATION } from '../../constants/limits';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import type { SimulatedLimitRecord, SimulatedPlanLimit } from '../../types/limits';
import { lastingSimulation, simulationRecord } from '../../utils/claude/SimulatedLimits';
import { AnthropicTokenProxy } from '../AnthropicTokenProxy';
import { LimitSimulationScope } from './LimitSimulationScope';

/**
 * The simulated plan limit of `/simlimit` (LIMIT_SIMULATION) in the state bucket, applied to this process's token proxy
 * (AnthropicTokenProxy.simulatedLimit): the worker writes both copies and reads its own at start; the fast lane reads
 * its copy at each invocation and again as messages arrive (taken as current for CACHE_MS), so its own Claude is
 * refused like the worker's while the window lasts. `/simlimit off` writes the off state to the copies (the fast lane's
 * role cannot delete its copy). Outside the template's own stack (LimitSimulationScope) nothing is read or written and
 * the proxy never simulates.
 */
@injectable()
export class SimulatedLimitState {
  private readonly logger: Logger;
  /** When this process last read its copy (ms), for `refresh`. */
  private readAt: number | null = null;
  /**
   * The simulated window ended (`/simlimit off`, or a copy read with it gone): the lane forgets the limit it remembered
   * from the refusals, so the next message goes to Claude at once (set by the lane).
   */
  public onEnded: () => void = () => undefined;

  constructor(
    @inject(AnthropicTokenProxy) private readonly proxy: AnthropicTokenProxy,
    @inject(StateStore) private readonly store: StateStore,
    @inject(LimitSimulationScope) private readonly scope: LimitSimulationScope,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('SimulatedLimitState');
  }

  /** This stack has the simulation (the template's own). */
  public get enabled(): boolean {
    return this.scope.enabled;
  }

  /** Read the copy at `key` and apply it: a window that still lasts refuses model requests; none lets them go. */
  public async load(key: string, now = Date.now()): Promise<void> {
    if (!this.enabled) return;
    this.readAt = now;
    const saved = await this.store.getJson<SimulatedLimitRecord>(key, {
      accessDeniedIsMissing: true,
    });
    this.apply(lastingSimulation(saved, now));
  }

  /** `load`, unless this process read its copy less than CACHE_MS ago. */
  public async refresh(key: string, now = Date.now()): Promise<void> {
    if (this.readAt !== null && now - this.readAt < LIMIT_SIMULATION.CACHE_MS) return;
    await this.load(key, now);
  }

  /**
   * The fast lane's `/simlimit` (before it hands the command to the worker): its own copy written and its proxy set at
   * once, so its very next message is refused (or let go) without waiting for the worker's write.
   */
  public async applyOwn(limit: SimulatedPlanLimit | null, now = Date.now()): Promise<void> {
    if (!this.enabled) return;
    await this.store.putJson(LIMIT_SIMULATION.FAST_LANE_KEY, simulationRecord(limit));
    this.readAt = now;
    this.apply(limit, true);
  }

  /** The worker's `/simlimit`: start (`limit`) or end (null) the window in both copies and in this proxy. */
  public async save(limit: SimulatedPlanLimit | null): Promise<void> {
    if (!this.enabled) return;
    const record = simulationRecord(limit);
    await Promise.all(
      [LIMIT_SIMULATION.WORKER_KEY, LIMIT_SIMULATION.FAST_LANE_KEY].map((key) =>
        this.store.putJson(key, record)
      )
    );
    this.apply(limit, true);
  }

  /**
   * The proxy refuses until `limit`'s reset (null: lets requests go). The lane hears of an ended window: one read gone,
   * or the owner's `/simlimit off` (`command`: also when this process had none, the lane may remember its refusals).
   */
  private apply(limit: SimulatedPlanLimit | null, command = false): void {
    const before = this.proxy.simulatedLimit;
    this.proxy.simulatedLimit = limit;
    if (limit && (before?.claim !== limit.claim || before.resetsAt !== limit.resetsAt))
      this.logger.info(`simulated ${limit.claim} limit until ${limit.resetsAt}`);
    else if (!limit && (before || command)) {
      this.logger.info('simulated limit off');
      this.onEnded();
    }
  }
}
