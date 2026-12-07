import { describe, expect, it } from 'vitest';
import { oncallRunsPath } from '../Oncall';
import { DEFAULT_ONCALL_WORKFLOW, projectConfig } from '../../Project';

const REPO = 'example-owner/example-project';
const PROJECT_WORKFLOW = 'e2e-manual.yml';
const NOW = Date.parse('2026-12-05T21:30:00Z');

describe('the on-call workflow both lanes look up (module input oncall_workflow)', () => {
  it('comes from ONCALL_WORKFLOW', () => {
    expect(
      projectConfig({ GITHUB_REPO: REPO, ONCALL_WORKFLOW: PROJECT_WORKFLOW }).oncallWorkflow
    ).toBe(PROJECT_WORKFLOW);
  });

  it("is the module's default when the stack does not set it", () => {
    expect(projectConfig({ GITHUB_REPO: REPO }).oncallWorkflow).toBe(DEFAULT_ONCALL_WORKFLOW);
  });

  it('is empty when the project has no daily on-call (the stack sets it empty)', () => {
    expect(projectConfig({ GITHUB_REPO: REPO, ONCALL_WORKFLOW: '' }).oncallWorkflow).toBe('');
    expect(projectConfig({ GITHUB_REPO: REPO, ONCALL_WORKFLOW: ' ' }).oncallWorkflow).toBe('');
  });

  it('is the workflow in the runs path', () => {
    const path = oncallRunsPath(REPO, PROJECT_WORKFLOW, NOW);
    expect(path.startsWith(`repos/${REPO}/actions/workflows/${PROJECT_WORKFLOW}/runs?`)).toBe(true);
  });
});
