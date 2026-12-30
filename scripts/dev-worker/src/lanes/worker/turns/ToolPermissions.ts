import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../../di/decorators';
import { BestEffort } from '../../../core/BestEffort';
import { LoggerFactory } from '../../../core/LoggerFactory';
import type { Logger } from '../../../core/Logger';
import { MODES } from '../../../constants/chat';
import { WORKER_KEYS } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { Interactions, type PendingEntry } from '../../../services/chat/Interactions';
import { readPlainFile } from '../../../utils/Isolation';
import { planKeyboard } from '../../../utils/claude/InteractionKeyboards';
import {
  escapeHtml,
  planMessages,
  planSlug,
  planTitle,
} from '../../../utils/telegram/TelegramFormat';
import type { PermissionAnswer } from '../../../types/chat';
import { NO_FOLLOW } from '../../../clients/aws/S3TreeSync';
import { IsolationRunner } from '../isolation/IsolationRunner';
import { WorkerPaths } from '../session/WorkerPaths';
import { WorkerSettings } from '../settings/WorkerSettings';
import { WorkerState } from '../session/WorkerState';

/** The SDK's canUseTool options the worker reads. */
export interface ToolOptions {
  signal: AbortSignal;
  toolUseID: string;
  [key: string]: unknown;
}

/**
 * Claude Code's permission callback (canUseTool): questions and plans go to the owner in every mode, other prompts by
 * the mode (bypass allows them, manual asks). A plan (ExitPlanMode) is shown formatted, saved as a version under
 * plans/ with the owner's decision appended, and answered with "run it in auto / bypass / manual" or "revise".
 */
@injectable()
export class ToolPermissions {
  private readonly logger: Logger;
  /** Versions of the plan under review (reset once a plan is approved). */
  private planDraft: { slug: string; version: number } | null = null;

  constructor(
    @inject(WorkerState) private readonly state: WorkerState,
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(WorkerSettings) private readonly settings: WorkerSettings,
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(Chat) private readonly chat: Chat,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ToolPermissions');
  }

  /** canUseTool of the session. */
  public async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: ToolOptions
  ): Promise<PermissionAnswer> {
    try {
      if (toolName === 'AskUserQuestion')
        return await this.interactions.askQuestions(input, options.signal);
      if (toolName === 'ExitPlanMode') return await this.reviewPlan(input, options);
      if (toolName === 'EnterPlanMode') {
        this.state.modeAfterTool.set(options.toolUseID, 'plan');
        return { behavior: 'allow', updatedInput: input };
      }
      const mode = this.settings.currentMode();
      // Plan mode lets Claude Code write its own plan file
      const planFile =
        typeof input.file_path === 'string' &&
        input.file_path.startsWith(this.paths.claudePlansDir);
      if (mode === 'bypass' || planFile) return { behavior: 'allow', updatedInput: input };
      return await this.interactions.askPermission(toolName, input, options as never);
    } catch (error) {
      this.logger.error('canUseTool failed', { error });
      return {
        behavior: 'deny',
        message: `The worker failed to ask the owner: ${String((error as Error).message ?? error)}`,
      };
    }
  }

  /** The plan Claude submits with ExitPlanMode: its input, else the newest plan file Claude Code wrote. */
  private planOf(input: Record<string, unknown>): string {
    if (typeof input.plan === 'string' && input.plan.trim()) return input.plan.trim();
    const dir = this.paths.claudePlansDir;
    if (!existsSync(dir)) return '';
    const newest = readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .map((name) => join(dir, name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
    return newest ? readPlainFile(newest, 'utf8').trim() : '';
  }

  /** Save a plan version to the plans directory and S3 (plans/<date>-<title>[-vN].md). */
  private async storePlan(name: string, text: string): Promise<void> {
    const { plansDir, bucket } = this.paths;
    mkdirSync(plansDir, { recursive: true });
    this.isolation.writeIntoClaudeHome(join(plansDir, name), `${text}\n`);
    await this.isolation.awsClaude(
      's3',
      'cp',
      join(plansDir, name),
      `s3://${bucket}/${WORKER_KEYS.PLANS_PREFIX}${name}`,
      ...NO_FOLLOW,
      '--quiet'
    );
  }

  private async storePlanQuietly(name: string, text: string): Promise<void> {
    await this.bestEffort.run(
      { reason: 'plan version', service: 'S3', operation: 'putObject' },
      () => this.storePlan(name, text)
    );
  }

  /** ExitPlanMode: the plan to the chat with "run it in auto / bypass / manual" or "revise". */
  private async reviewPlan(
    input: Record<string, unknown>,
    options: ToolOptions
  ): Promise<PermissionAnswer> {
    const plan = this.planOf(input) || this.i18n.t('worker.planMissing');
    const title = planTitle(this.i18n, plan);
    const draft = this.planDraft
      ? { ...this.planDraft, version: this.planDraft.version + 1 }
      : { slug: planSlug(title), version: 1 };
    this.planDraft = draft;
    const name = `${draft.slug}${draft.version > 1 ? `-v${draft.version}` : ''}.md`;
    await this.storePlanQuietly(name, plan);
    const header = this.i18n.t('worker.planHeader', {
      version: draft.version > 1 ? ` · v${draft.version}` : '',
      file: escapeHtml(WORKER_KEYS.PLANS_PREFIX + name),
    });
    const id = this.interactions.newPendingId();
    let last: { message_id: number } | undefined;
    for (const html of planMessages(plan, header)) last = await this.chat.sayHtml(html);
    const question = this.i18n.t('worker.planQuestion');
    const sent = await this.chat.sayHtml(question, planKeyboard(this.i18n, id));
    const entry: PendingEntry = {
      id,
      kind: 'p',
      html: question,
      messageId: sent?.message_id ?? last?.message_id,
      takesText: true,
    } as PendingEntry;
    const result = await this.interactions.waitForOwner(entry, options.signal);
    const decide = (decision: string): Promise<void> =>
      this.storePlanQuietly(
        name,
        `${plan}\n\n---\n_Decision (${new Date().toISOString()}): ${decision}_`
      );
    if (result.aborted || result.timeout) {
      if (entry.messageId)
        await this.chat.editHtml(
          entry.messageId,
          `${question}\n\n${this.interactions.giveUpText(result)}`
        );
      await decide(result.aborted ? 'cancelled' : 'no answer');
      return {
        behavior: 'deny',
        message: 'The owner has not approved the plan yet; stay in plan mode and wait.',
      };
    }
    if (result.mode) {
      if (entry.messageId)
        await this.chat.editHtml(
          entry.messageId,
          `${question}\n\n${this.i18n.t('worker.planApproved', { mode: result.mode })}`
        );
      await decide(`approved, run in ${result.mode} mode`);
      this.planDraft = null;
      // Set once the tool has run: ExitPlanMode itself leaves plan mode for Claude Code's previous mode
      this.state.modeAfterTool.set(options.toolUseID, result.mode);
      return { behavior: 'allow', updatedInput: input };
    }
    if (entry.messageId)
      await this.chat.editHtml(
        entry.messageId,
        `${question}\n\n${this.i18n.t('worker.planRevise', { answer: escapeHtml(result.answer ?? '') })}`
      );
    await decide(`revise: ${result.answer}`);
    return {
      behavior: 'deny',
      message: `The owner wants changes to the plan before it runs: ${result.answer}\nRevise the plan and submit it again with ExitPlanMode (stay in plan mode).`,
    };
  }

  /** A button of the plan question: run it in a mode, or revise (the owner's next text is the change). */
  public async onPlanButton(entry: PendingEntry, value: string): Promise<void> {
    if (MODES[value] && value !== 'plan') {
      entry.resolve?.({ mode: value });
      return;
    }
    if (value === 'revise') {
      this.interactions.setTextTarget(entry);
      if (entry.messageId)
        await this.chat.editHtml(
          entry.messageId,
          `${entry.html}\n\n${this.i18n.t('worker.planWhatToChange')}`
        );
    }
  }
}
