/** Ported from project.test.mjs (expectations unchanged; the TypeScript config also carries oncallWorkflow). */
import { describe, expect, it } from 'vitest';
import { DEFAULT_ONCALL_WORKFLOW, projectConfig, renderPrompt } from '../Project';

describe('renderPrompt', () => {
  it('fills the project names and keeps unknown placeholders', () => {
    const config = {
      repo: 'o/app',
      repoName: 'app',
      projectName: 'app',
      namePrefix: 'app-prod',
      oncallWorkflow: DEFAULT_ONCALL_WORKFLOW,
    };
    expect(
      renderPrompt(
        '{{REPO_NAME}} at {{REPO}}: {{PROJECT}}-* in {{NAME_PREFIX}} / {{OTHER}}',
        config
      )
    ).toBe('app at o/app: app-* in app-prod / {{OTHER}}');
  });
});

describe('projectConfig', () => {
  it('takes the project names from the environment the stack module sets', () => {
    expect(
      projectConfig({ GITHUB_REPO: 'owner/my-app', DEV_OPS_FUNCTION: 'my-app-prod-dev-ops' })
    ).toEqual({
      repo: 'owner/my-app',
      repoName: 'my-app',
      namePrefix: 'my-app-prod',
      projectName: 'my-app',
      oncallWorkflow: DEFAULT_ONCALL_WORKFLOW,
    });
    expect(projectConfig({ DEV_BOT_FUNCTION: 'x-staging-dev-bot' }).projectName).toBe('x');
  });

  it('lets explicit NAME_PREFIX / PROJECT_NAME win; without anything the repository name', () => {
    expect(
      projectConfig({ GITHUB_REPO: 'o/r', NAME_PREFIX: 'p-qa', PROJECT_NAME: 'p' })
    ).toMatchObject({
      repo: 'o/r',
      repoName: 'r',
      namePrefix: 'p-qa',
      projectName: 'p',
    });
    expect(projectConfig({})).toMatchObject({
      repo: '',
      repoName: 'project',
      namePrefix: 'project',
      projectName: 'project',
    });
  });
});
