import { inject, injectable } from '../../di/decorators';
import { LIMIT_SIMULATION } from '../../constants/limits';
import { Config } from '../../core/Config';

/**
 * Whether this stack has the plan-limit simulation (`/simlimit`, LIMIT_SIMULATION): only the template's own stack, told
 * by the repository both lanes serve (GITHUB_REPO, which the stack module gives them), compared case-insensitively. In
 * any other project the command is not handled, its state never read and the token proxy never simulates.
 *
 * Env: GITHUB_REPO.
 */
@injectable()
export class LimitSimulationScope {
  public readonly enabled: boolean;

  constructor(@inject(Config) config: Config) {
    this.enabled =
      (config.string('GITHUB_REPO') ?? '').trim().toLowerCase() ===
      LIMIT_SIMULATION.TEMPLATE_REPOSITORY;
  }
}
