import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER_KEYS } from '../../../../constants/worker';
import { Translator } from '../../../../i18n/Translator';
import type { OwnerAnswer, PendingEntry } from '../../../../services/chat/Interactions';
import { createTestContainer, useRealTimers } from '../../../../test-utils';
import type { PermissionAnswer } from '../../../../types/chat';
import { planKeyboard } from '../../../../utils/claude/InteractionKeyboards';
import {
  escapeHtml,
  planMessages,
  planSlug,
  planTitle,
} from '../../../../utils/telegram/TelegramFormat';
import { NO_FOLLOW } from '../../../../clients/aws/S3TreeSync';
import { type ToolOptions, ToolPermissions } from '../ToolPermissions';
import { bindToolPermissions, type ToolPermissionsMocks } from './__mocks__/ToolPermissions.mock';
import { TEST_BUCKET } from '../../__tests__/__mocks__/WorkerPaths.mock';

const NOW = new Date('2026-12-06T10:30:00.000Z');
const TOOL_USE_ID = 'toolu_01';
const PENDING_ID = 'p1';
const PLAN_TITLE = 'Add tests';
const PLAN = `# ${PLAN_TITLE}\n\n1. Write them.\n2. Run them.`;
const PLAN_MESSAGE_ID = 41;
const QUESTION_MESSAGE_ID = 42;
const REVISION = 'Use <fake> timers';
const GIVE_UP = 'No answer.';
const FAILURE_TEXT = 'socket closed';
const MS_PER_SECOND = 1000;
const ALLOWED: PermissionAnswer = { behavior: 'allow', updatedInput: {} };
const SECONDS_AGO = { OLD: 120, NEW: 60 } as const;

describe('ToolPermissions', () => {
  let mocks: ToolPermissionsMocks;
  let permissions: ToolPermissions;
  let i18n: Translator;
  let options: ToolOptions;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    const container = createTestContainer();
    mocks = bindToolPermissions(container);
    permissions = container.get(ToolPermissions);
    i18n = container.get(Translator);
    options = { signal: new AbortController().signal, toolUseID: TOOL_USE_ID };
  });

  afterEach(() => {
    useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('canUseTool', () => {
    it("AskUserQuestion: the owner's answers, in every mode", async () => {
      const input = { questions: [] };
      mocks.interactions.askQuestions.mockResolvedValue(ALLOWED);

      await expect(permissions.canUseTool('AskUserQuestion', input, options)).resolves.toBe(
        ALLOWED
      );
      expect(mocks.interactions.askQuestions).toHaveBeenCalledWith(input, options.signal);
    });

    it('EnterPlanMode: allowed, plan mode once the tool has run', async () => {
      const input = {};

      await expect(permissions.canUseTool('EnterPlanMode', input, options)).resolves.toEqual({
        behavior: 'allow',
        updatedInput: input,
      });
      expect(mocks.state.modeAfterTool.get(TOOL_USE_ID)).toBe('plan');
    });

    it('bypass mode: allowed without asking', async () => {
      mocks.settings.currentMode.mockReturnValue('bypass');
      const input = { command: 'rm -rf build' };

      await expect(permissions.canUseTool('Bash', input, options)).resolves.toEqual({
        behavior: 'allow',
        updatedInput: input,
      });
      expect(mocks.interactions.askPermission).not.toHaveBeenCalled();
    });

    it("manual mode: Claude Code's own plan file is allowed, anything else asks the owner", async () => {
      mocks.settings.currentMode.mockReturnValue('manual');
      mocks.interactions.askPermission.mockResolvedValue(ALLOWED);
      const planFile = { file_path: join(mocks.paths.claudePlansDir, 'plan.md') };
      const other = { file_path: join(mocks.paths.repoDir, 'README.md') };

      await expect(permissions.canUseTool('Write', planFile, options)).resolves.toEqual({
        behavior: 'allow',
        updatedInput: planFile,
      });
      await expect(permissions.canUseTool('Write', other, options)).resolves.toBe(ALLOWED);
      expect(mocks.interactions.askPermission).toHaveBeenCalledTimes(1);
      expect(mocks.interactions.askPermission).toHaveBeenCalledWith('Write', other, options);
    });

    it('a failure to ask: denied with the reason', async () => {
      mocks.settings.currentMode.mockReturnValue('manual');
      mocks.interactions.askPermission.mockRejectedValue(new Error('chat down'));

      const answer = await permissions.canUseTool('Bash', {}, options);

      expect(answer).toMatchObject({
        behavior: 'deny',
        message: expect.stringMatching(/chat down/),
      });
    });

    it('a thrown value that is not an error: denied with it as text', async () => {
      mocks.settings.currentMode.mockReturnValue('manual');
      mocks.interactions.askPermission.mockRejectedValue(FAILURE_TEXT);

      const answer = await permissions.canUseTool('Bash', {}, options);

      expect(answer).toMatchObject({ message: expect.stringContaining(FAILURE_TEXT) });
    });
  });

  describe('ExitPlanMode', () => {
    const question = () => i18n.t('worker.planQuestion');
    const planName = (title: string, suffix = '') => `${planSlug(title, NOW)}${suffix}.md`;
    const stored = (name: string) => join(mocks.paths.plansDir, name);
    const decision = (text: string) =>
      `${PLAN}\n\n---\n_Decision (${NOW.toISOString()}): ${text}_\n`;
    const answering = (answer: OwnerAnswer) => {
      mocks.interactions.newPendingId.mockReturnValue(PENDING_ID);
      mocks.chat.sayHtml.mockImplementation(async (html) => ({
        message_id: html === question() ? QUESTION_MESSAGE_ID : PLAN_MESSAGE_ID,
      }));
      mocks.interactions.waitForOwner.mockResolvedValue(answer);
    };
    const review = (input: Record<string, unknown> = { plan: PLAN }) =>
      permissions.canUseTool('ExitPlanMode', input, options);

    it('approved: the plan shown, saved with the decision, run in the chosen mode', async () => {
      answering({ mode: 'auto' });
      const name = planName(PLAN_TITLE);
      const header = i18n.t('worker.planHeader', {
        version: '',
        file: escapeHtml(WORKER_KEYS.PLANS_PREFIX + name),
      });

      const answer = await review();

      expect(answer).toEqual({ behavior: 'allow', updatedInput: { plan: PLAN } });
      const shown = mocks.chat.sayHtml.mock.calls;
      expect(shown.slice(0, -1).map(([html]) => html)).toEqual(planMessages(PLAN, header));
      expect(shown.at(-1)).toEqual([question(), planKeyboard(i18n, PENDING_ID)]);
      expect(mocks.interactions.waitForOwner).toHaveBeenCalledWith(
        {
          id: PENDING_ID,
          kind: 'p',
          html: question(),
          messageId: QUESTION_MESSAGE_ID,
          takesText: true,
        },
        options.signal
      );
      expect(mocks.chat.editHtml).toHaveBeenCalledWith(
        QUESTION_MESSAGE_ID,
        `${question()}\n\n${i18n.t('worker.planApproved', { mode: 'auto' })}`
      );
      expect(mocks.isolation.writeIntoClaudeHome.mock.calls).toEqual([
        [stored(name), `${PLAN}\n`],
        [stored(name), decision('approved, run in auto mode')],
      ]);
      expect(mocks.isolation.awsClaude).toHaveBeenCalledWith(
        's3',
        'cp',
        stored(name),
        `s3://${TEST_BUCKET}/${WORKER_KEYS.PLANS_PREFIX}${name}`,
        ...NO_FOLLOW,
        '--quiet'
      );
      expect(mocks.state.modeAfterTool.get(TOOL_USE_ID)).toBe('auto');
      expect(permissions['planDraft']).toBeNull();
    });

    it('revise: denied with the change; the next submission is a new version of the same plan', async () => {
      answering({ answer: REVISION });
      const name = planName(PLAN_TITLE);

      const first = await review();

      expect(first).toMatchObject({
        behavior: 'deny',
        message: expect.stringContaining(REVISION),
      });
      expect(mocks.chat.editHtml).toHaveBeenCalledWith(
        QUESTION_MESSAGE_ID,
        `${question()}\n\n${i18n.t('worker.planRevise', { answer: escapeHtml(REVISION) })}`
      );
      expect(mocks.isolation.writeIntoClaudeHome).toHaveBeenLastCalledWith(
        stored(name),
        decision(`revise: ${REVISION}`)
      );
      expect(mocks.state.modeAfterTool.has(TOOL_USE_ID)).toBe(false);

      mocks.chat.sayHtml.mockClear();
      await review();

      const second = planName(PLAN_TITLE, '-v2');
      expect(mocks.isolation.writeIntoClaudeHome).toHaveBeenCalledWith(stored(second), `${PLAN}\n`);
      expect(mocks.chat.sayHtml.mock.calls[0][0]).toContain(
        i18n.t('worker.planHeader', {
          version: ' · v2',
          file: escapeHtml(WORKER_KEYS.PLANS_PREFIX + second),
        })
      );
    });

    it('revise with an empty answer: an empty change shown', async () => {
      answering({});

      await review();

      expect(mocks.chat.editHtml).toHaveBeenCalledWith(
        QUESTION_MESSAGE_ID,
        `${question()}\n\n${i18n.t('worker.planRevise', { answer: '' })}`
      );
    });

    it.each([
      [{ timeout: true }, 'no answer'],
      [{ aborted: true }, 'cancelled'],
    ])(
      'given up (%o): the question closed, saved as "%s", stays in plan mode',
      async (result, text) => {
        answering(result);
        mocks.interactions.giveUpText.mockReturnValue(GIVE_UP);

        const answer = await review();

        expect(answer).toMatchObject({ behavior: 'deny' });
        expect(mocks.interactions.giveUpText).toHaveBeenCalledWith(result);
        expect(mocks.chat.editHtml).toHaveBeenCalledWith(
          QUESTION_MESSAGE_ID,
          `${question()}\n\n${GIVE_UP}`
        );
        expect(mocks.isolation.writeIntoClaudeHome).toHaveBeenLastCalledWith(
          stored(planName(PLAN_TITLE)),
          decision(text)
        );
      }
    );

    it("the question's message missing: the plan's last message is the one updated", async () => {
      answering({ mode: 'bypass' });
      mocks.chat.sayHtml.mockImplementation(async (html) =>
        html === question() ? (undefined as never) : { message_id: PLAN_MESSAGE_ID }
      );

      await review();

      expect(mocks.chat.editHtml).toHaveBeenCalledWith(PLAN_MESSAGE_ID, expect.any(String));
    });

    it.each([{ mode: 'auto' }, { answer: REVISION }, { timeout: true }])(
      'no message sent at all (%o): nothing to update',
      async (result) => {
        answering(result);
        mocks.chat.sayHtml.mockResolvedValue(undefined as never);

        await review();

        expect(mocks.chat.editHtml).not.toHaveBeenCalled();
      }
    );

    describe('the plan without a text in the input', () => {
      const missing = () => i18n.t('worker.planMissing');

      it('the newest plan file Claude Code wrote (Markdown only)', async () => {
        answering({ mode: 'auto' });
        const dir = mocks.paths.claudePlansDir;
        mkdirSync(dir, { recursive: true });
        const at = (secondsAgo: number) => new Date(NOW.getTime() - secondsAgo * MS_PER_SECOND);
        writeFileSync(join(dir, 'old.md'), '# Old plan');
        utimesSync(join(dir, 'old.md'), at(SECONDS_AGO.OLD), at(SECONDS_AGO.OLD));
        writeFileSync(join(dir, 'new.md'), `\n${PLAN}\n\n`);
        utimesSync(join(dir, 'new.md'), at(SECONDS_AGO.NEW), at(SECONDS_AGO.NEW));
        writeFileSync(join(dir, 'notes.txt'), 'not a plan');

        await review({ plan: '   ' });

        expect(mocks.isolation.writeIntoClaudeHome).toHaveBeenCalledWith(
          stored(planName(PLAN_TITLE)),
          `${PLAN}\n`
        );
      });

      it.each([
        ['no plans directory', false],
        ['no plan file in it', true],
      ])('%s: a placeholder text', async (_case, withDir) => {
        answering({ mode: 'auto' });
        if (withDir) mkdirSync(mocks.paths.claudePlansDir, { recursive: true });

        await review({});

        expect(mocks.isolation.writeIntoClaudeHome).toHaveBeenCalledWith(
          stored(planName(planTitle(i18n, missing()))),
          `${missing()}\n`
        );
      });
    });
  });

  describe('onPlanButton', () => {
    const QUESTION_HTML = '<b>Run?</b>';
    const entry = (messageId?: number): PendingEntry => ({
      id: PENDING_ID,
      kind: 'p',
      html: QUESTION_HTML,
      messageId,
      resolve: vi.fn(),
    });

    it.each(['auto', 'bypass', 'manual'])('"%s": approves the plan in that mode', async (mode) => {
      const pending = entry(QUESTION_MESSAGE_ID);

      await permissions.onPlanButton(pending, mode);

      expect(pending.resolve).toHaveBeenCalledWith({ mode });
      expect(mocks.chat.editHtml).not.toHaveBeenCalled();
    });

    it.each(['plan', 'unknown'])('"%s": ignored', async (value) => {
      const pending = entry(QUESTION_MESSAGE_ID);

      await permissions.onPlanButton(pending, value);

      expect(pending.resolve).not.toHaveBeenCalled();
      expect(mocks.interactions.setTextTarget).not.toHaveBeenCalled();
      expect(mocks.chat.editHtml).not.toHaveBeenCalled();
    });

    it("revise: the owner's next text is the change, the question asks for it", async () => {
      const pending = entry(QUESTION_MESSAGE_ID);

      await permissions.onPlanButton(pending, 'revise');

      expect(pending.resolve).not.toHaveBeenCalled();
      expect(mocks.interactions.setTextTarget).toHaveBeenCalledWith(pending);
      expect(mocks.chat.editHtml).toHaveBeenCalledWith(
        QUESTION_MESSAGE_ID,
        `${QUESTION_HTML}\n\n${i18n.t('worker.planWhatToChange')}`
      );
    });

    it('revise without a message: only the text target', async () => {
      const pending = entry();

      await permissions.onPlanButton(pending, 'revise');

      expect(mocks.interactions.setTextTarget).toHaveBeenCalledWith(pending);
      expect(mocks.chat.editHtml).not.toHaveBeenCalled();
    });
  });
});
