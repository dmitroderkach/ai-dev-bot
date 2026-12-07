import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ONCALL } from '../../../constants/oncall';
import { oncallReportSent, oncallRunsPath } from '../Oncall';
import { DEFAULT_ONCALL_WORKFLOW, projectConfig } from '../../Project';

/** The template's on-call workflow, the one the module's default (oncall.yml) names. */
const TEMPLATE_WORKFLOW = readFileSync(
  fileURLToPath(
    new URL(`../../../../../../.github/workflows/${DEFAULT_ONCALL_WORKFLOW}`, import.meta.url)
  ),
  'utf8'
);
/** The `- name:` of every step of the workflow. */
const STEP_NAMES = [...TEMPLATE_WORKFLOW.matchAll(/^\s*- name: (.+)$/gm)].map((match) =>
  match[1].trim()
);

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

describe("the template's on-call workflow as both lanes detect its reports", () => {
  it('its step that sends the report to the chat is one the lanes look for', () => {
    const sending = STEP_NAMES.filter((name) =>
      (ONCALL.CHAT_STEPS as readonly string[]).includes(name)
    );
    expect(sending).toEqual(['Send the report']);
    expect(oncallReportSent([{ steps: [{ name: sending[0], conclusion: 'success' }] }])).toBe(true);
  });

  it('a report step that was skipped or failed is no report; other steps are none either', () => {
    expect(
      oncallReportSent([{ steps: [{ name: 'Send the report', conclusion: 'skipped' }] }])
    ).toBe(false);
    expect(
      oncallReportSent([{ steps: [{ name: 'Send the report', conclusion: 'failure' }] }])
    ).toBe(false);
    expect(oncallReportSent([{ steps: [{ name: 'Project checks', conclusion: 'success' }] }])).toBe(
      false
    );
  });

  it("an older or a project's own workflow: its report steps still count", () => {
    for (const name of ['Send to Telegram', 'Report on-call failure'])
      expect(oncallReportSent([{ steps: [{ name, conclusion: 'success' }] }])).toBe(true);
  });

  it('it uploads the artifact the lanes download, without the agent transcript', () => {
    const upload = TEMPLATE_WORKFLOW.slice(TEMPLATE_WORKFLOW.indexOf('actions/upload-artifact'));
    expect(upload).toMatch(new RegExp(`\\n\\s+name: ${ONCALL.ARTIFACT}\\n`));
    expect(upload).toContain('oncall/report.txt');
    expect(upload).toContain('oncall/message.txt');
    expect(upload).not.toMatch(/^\s*oncall\/\s*$/m);
    expect(upload).not.toContain('claude-transcript');
  });
});
