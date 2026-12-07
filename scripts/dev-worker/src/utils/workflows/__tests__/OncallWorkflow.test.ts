import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ONCALL } from '../../../constants/oncall';
import { oncallReportSent, oncallRunsPath } from '../Oncall';
import { DEFAULT_ONCALL_WORKFLOW, projectConfig } from '../../Project';

const REPOSITORY_ROOT = '../../../../../../';
const readRepositoryFile = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`${REPOSITORY_ROOT}${path}`, import.meta.url)), 'utf8');
/** The template's agent run: the reusable workflow (a job of its own) that wraps the composite action. */
const AGENT_RUN = readRepositoryFile('.github/workflows/agent-run.yml');
/** The composite action a project's own on-call job runs as its steps, and the script that does its parts. */
const AGENT_RUN_ACTION = readRepositoryFile('.github/actions/agent-run/action.yml');
const AGENT_RUN_DRIVER = readRepositoryFile('scripts/oncall/agent-run.sh');
/** The example project's on-call workflow: what a project copies under the module's default name (oncall.yml). */
const EXAMPLE_CALLER = readRepositoryFile(
  `examples/project/.github/workflows/${DEFAULT_ONCALL_WORKFLOW}`
);
/** Its one on-call job (the last job of the file). */
const EXAMPLE_ONCALL_JOB = EXAMPLE_CALLER.slice(EXAMPLE_CALLER.indexOf('\n  oncall:'));
/** How the agent run lays out the public artifact (stage). */
const AGENT_RUN_FILES = readRepositoryFile('scripts/oncall/agent-run-files.sh');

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

/** The steps of a workflow (or of one of its jobs): each one's name, the comment lines right above it and its body. */
interface WorkflowStep {
  name: string;
  comment: string;
  body: string;
}
const COMMENT_LINE = /^\s*#/;
/** The comment lines at the end of `lines` (an empty last line, the end of the text before a step, aside). */
const trailingComments = (lines: string[]): string[] => {
  const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  let start = end;
  while (start > 0 && COMMENT_LINE.test(lines[start - 1])) start--;
  return lines.slice(start, end);
};
const stepsOf = (text: string): WorkflowStep[] => {
  const parts = text.split(/^ *- name: /m);
  return parts.slice(1).map((part, index) => {
    const [name, ...lines] = part.split('\n');
    const next = trailingComments(lines);
    return {
      name: name.trim(),
      comment: trailingComments(parts[index].split('\n')).join('\n'),
      body: lines.slice(0, lines.length - next.length - (lines.at(-1) === '' ? 1 : 0)).join('\n'),
    };
  });
};
/** The steps that post to the chat (the names the lanes look for) and the agent run part each one runs. */
const chatSteps = (text: string): string[] =>
  stepsOf(text)
    .filter((step) => (ONCALL.CHAT_STEPS as readonly string[]).includes(step.name))
    .map(
      (step) =>
        `${step.name}: ${/actions\/agent-run(@v[\d.]+)?\n/.test(step.body) ? 'agent-run' : 'other'} ${/mode: (\w+)/.exec(step.body)?.[1] ?? ''}`
    );
const EXPECTED_CHAT_STEPS = [
  'Send the report: agent-run send',
  'Report on-call failure: agent-run failure',
];

describe("the template's agent run as both lanes detect its reports", () => {
  it('its steps that post to the chat are the ones the lanes look for, in the wrapper and in a project job', () => {
    expect(chatSteps(AGENT_RUN)).toEqual(EXPECTED_CHAT_STEPS);
    expect(chatSteps(EXAMPLE_ONCALL_JOB)).toEqual(EXPECTED_CHAT_STEPS);
    for (const name of ['Send the report', 'Report on-call failure'])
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
    const upload = AGENT_RUN_ACTION.slice(AGENT_RUN_ACTION.indexOf('actions/upload-artifact'));
    expect(upload).toMatch(new RegExp(`\\n\\s+name: ${ONCALL.ARTIFACT}\\n`));
    expect(upload).toContain('path: ${{ runner.temp }}/oncall-public/');
    expect(AGENT_RUN_DRIVER).toContain('agent-run-files.sh" stage "$RUNNER_TEMP/oncall-public"');
    expect(AGENT_RUN_FILES).toContain('report.txt message.txt reasons.txt failure.txt');
    expect(AGENT_RUN_FILES).toContain("the agent's transcript is never public");
  });

  it('it runs the template at its own ref, never the copy in the project', () => {
    expect(AGENT_RUN).toContain('repository: ${{ job.workflow_repository }}');
    expect(AGENT_RUN).toContain('ref: ${{ job.workflow_sha }}');
    expect(AGENT_RUN).toContain('uses: ./.agent-run/.github/actions/agent-run\n');
    expect(AGENT_RUN_ACTION).toContain(
      'bash "$GITHUB_ACTION_PATH/../../../scripts/oncall/agent-run.sh"'
    );
    for (const text of [AGENT_RUN, AGENT_RUN_ACTION]) {
      expect(text).not.toMatch(/node scripts\//);
      expect(text).not.toMatch(/bash scripts\//);
    }
  });

  it("the secrets stay in the action's own processes: never in GITHUB_ENV or an output", () => {
    for (const text of [AGENT_RUN_DRIVER, AGENT_RUN_ACTION])
      expect(text).not.toMatch(/>>\s*"?\$\{?GITHUB_ENV/);
    expect(AGENT_RUN_ACTION).not.toMatch(/aws-actions\/configure-aws-credentials/);
    const outputs = AGENT_RUN_ACTION.slice(
      AGENT_RUN_ACTION.indexOf('\noutputs:'),
      AGENT_RUN_ACTION.indexOf('\nruns:')
    );
    expect(outputs).not.toMatch(/token|secret/i);
  });
});

describe("the example project's on-call workflow", () => {
  it("runs the template's actions in its on-call job by a version tag, after its own checks", () => {
    expect(EXAMPLE_ONCALL_JOB).toMatch(
      /uses: [\w.-]+\/ai-dev-bot\/\.github\/actions\/agent-run@v\d+\.\d+\.\d+\n/
    );
    expect(EXAMPLE_ONCALL_JOB).toMatch(
      /uses: [\w.-]+\/ai-dev-bot\/\.github\/actions\/chat-language@v\d+\.\d+\.\d+\n/
    );
    expect(EXAMPLE_ONCALL_JOB).toContain('instructions: scripts/oncall/instructions.md');
    expect(EXAMPLE_CALLER).toContain('\n  oncall:\n    # Also when the checks job broke');
    expect(EXAMPLE_ONCALL_JOB).toContain('needs: checks\n    if: always()\n');
  });

  it("marks every step of its on-call job as the template's or the project's", () => {
    const steps = stepsOf(EXAMPLE_ONCALL_JOB);
    expect(steps.length).toBeGreaterThan(EXPECTED_CHAT_STEPS.length);
    for (const step of steps) {
      const owner = /^ *# (template|project)\b/m.exec(step.comment)?.[1];
      expect(owner, step.name).toBe(
        /\/ai-dev-bot\/\.github\/actions\//.test(step.body) ? 'template' : 'project'
      );
    }
  });

  it("its checks job holds no AWS rights: OIDC is only the on-call job's", () => {
    const checks = EXAMPLE_CALLER.slice(
      EXAMPLE_CALLER.indexOf('\n  checks:'),
      EXAMPLE_CALLER.indexOf('\n  oncall:')
    );
    expect(checks).toContain('permissions:\n      contents: read\n');
    expect(checks).not.toContain('id-token');
    expect(checks).not.toContain('aws-');
  });
});
