import { describe, expect, it } from 'vitest';
import { LIMIT_SIMULATION } from '../../../constants/limits';
import { Config } from '../../../core/Config';
import { createTestContainer } from '../../../test-utils';
import { LimitSimulationScope } from '../LimitSimulationScope';

/** Whether a stack with this environment has the simulation. */
function enabled(env: Record<string, string>): boolean {
  const container = createTestContainer();
  container.bind(Config).toInstance(new Config(env));
  container.bind(LimitSimulationScope).toSelf();
  return container.get<LimitSimulationScope>(LimitSimulationScope).enabled;
}

describe('LimitSimulationScope', () => {
  it("on for the template's own repository, in any case", () => {
    expect(enabled({ GITHUB_REPO: LIMIT_SIMULATION.TEMPLATE_REPOSITORY })).toBe(true);
    expect(enabled({ GITHUB_REPO: 'DmitroDerkach/AI-Dev-Bot' })).toBe(true);
    expect(enabled({ GITHUB_REPO: ' DMITRODERKACH/AI-DEV-BOT ' })).toBe(true);
  });

  it('off for another repository (a project on the template, a fork) and for none', () => {
    expect(enabled({ GITHUB_REPO: 'example-owner/example-project' })).toBe(false);
    expect(enabled({ GITHUB_REPO: 'someone/ai-dev-bot' })).toBe(false);
    expect(enabled({ GITHUB_REPO: '' })).toBe(false);
    expect(enabled({})).toBe(false);
  });
});
