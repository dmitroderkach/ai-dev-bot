import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ONCALL } from '../../../constants/oncall';
import { oncallReportSent, oncallRunsPath } from '../Oncall';
import { DEFAULT_ONCALL_WORKFLOW, projectConfig } from '../../Project';

const REPOSITORY_ROOT = '../../../../../../';
const readRepositoryFile = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`${REPOSITORY_ROOT}${path}`, import.meta.url)), 'utf8');
/** The template's agent run, the reusable workflow every project's on-call calls. */
const AGENT_RUN = readRepositoryFile('.github/workflows/agent-run.yml');
/** The example project's on-call workflow: what a project copies under the module's default name (oncall.yml). */
const EXAMPLE_CALLER = readRepositoryFile(
  `examples/project/.github/workflows/${DEFAULT_ONCALL_WORKFLOW}`
);
/** How the agent run lays out the public artifact (stage). */
const AGENT_RUN_FILES = readRepositoryFile('scripts/oncall/agent-run-files.sh');
/** The `- name:` of every step of the agent run. */
const STEP_NAMES = [...AGENT_RUN.matchAll(/^\s*- name: (.+)$/gm)].map((match) => match[1].trim());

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

describe("the template's agent run as both lanes detect its reports", () => {
  it('its steps that post to the chat are the ones the lanes look for: the report and the failure notice', () => {
    const sending = STEP_NAMES.filter((name) =>
      (ONCALL.CHAT_STEPS as readonly string[]).includes(name)
    );
    expect(sending).toEqual(['Send the report', 'Report on-call failure']);
    for (const name of sending)
      expect(oncallReportSent([{ steps: [{ name, conclusion: 'success' }] }])).toBe(true);
  });

  it('a report step that was skipped or failed is no report; other steps are none either', () => {
    expect(
      oncallReportSent([{ steps: [{ name: 'Send the report', conclusion: 'skipped' }] }])
    ).toBe(false);
    expect(
      oncallReportSent([{ steps: [{ name: 'Send the report', conclusion: 'failure' }] }])
    ).toBe(false);
    expect(oncallReportSent([{ steps: [{ name: 'Decide', conclusion: 'success' }] }])).toBe(false);
  });

  it("an older or a project's own workflow: its report step still counts", () => {
    expect(
      oncallReportSent([{ steps: [{ name: 'Send to Telegram', conclusion: 'success' }] }])
    ).toBe(true);
  });

  it('it uploads the artifact the lanes download, staged from its root, without the agent transcript', () => {
    const upload = AGENT_RUN.slice(AGENT_RUN.indexOf('actions/upload-artifact'));
    expect(upload).toMatch(new RegExp(`\\n\\s+name: ${ONCALL.ARTIFACT}\\n`));
    expect(upload).toContain('path: ${{ runner.temp }}/oncall-public/');
    expect(AGENT_RUN).toContain('agent-run-files.sh" stage "$RUNNER_TEMP/oncall-public"');
    expect(AGENT_RUN_FILES).toContain('report.txt message.txt reasons.txt failure.txt');
    expect(AGENT_RUN_FILES).toContain("the agent's transcript is never public");
  });

  it('it runs the template at the called ref, never the copy in the project', () => {
    expect(AGENT_RUN).toContain('repository: ${{ job.workflow_repository }}');
    expect(AGENT_RUN).toContain('ref: ${{ job.workflow_sha }}');
    expect(AGENT_RUN).not.toMatch(/node scripts\//);
    expect(AGENT_RUN).not.toMatch(/bash scripts\//);
  });
});

describe("the example project's on-call workflow", () => {
  it("calls the template's agent run and chat language by a version tag, after its own checks", () => {
    expect(EXAMPLE_CALLER).toMatch(
      /uses: [\w.-]+\/ai-dev-bot\/\.github\/workflows\/agent-run\.yml@v\d+\.\d+\.\d+\n/
    );
    expect(EXAMPLE_CALLER).toMatch(
      /uses: [\w.-]+\/ai-dev-bot\/\.github\/workflows\/chat-language\.yml@v\d+\.\d+\.\d+\n/
    );
    expect(EXAMPLE_CALLER).toContain('instructions: scripts/oncall/instructions.md');
  });

  it("its checks job holds no AWS rights: OIDC is only the template's jobs'", () => {
    const checks = EXAMPLE_CALLER.slice(
      EXAMPLE_CALLER.indexOf('\n  checks:'),
      EXAMPLE_CALLER.indexOf('\n  agent:')
    );
    expect(checks).toContain('permissions:\n      contents: read\n');
    expect(checks).not.toContain('id-token');
    expect(checks).not.toContain('aws-actions');
  });
});
