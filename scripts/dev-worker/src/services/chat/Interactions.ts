import { inject, injectable } from '../../di/decorators';
import { Translator } from '../../i18n/Translator';
import type { AskQuestion, IncomingMessage, PermissionAnswer } from '../../types/chat';
import { escapeHtml } from '../../utils/telegram/TelegramFormat';
import {
  permissionHtml,
  permissionKeyboard,
  questionHtml,
  questionKeyboard,
  type PermissionDetails,
} from '../../utils/claude/InteractionKeyboards';
import { Chat } from './Chat';

/** A question / plan / permission prompt nobody answers is given up after this long (the turn ends, idle follows). */
export const ANSWER_TIMEOUT_MS = 60 * 60 * 1000;
const MINUTE_MS = 60000;
const BASE36 = 36;

/** How a wait for the owner ended. */
export interface OwnerAnswer {
  aborted?: boolean;
  timeout?: boolean;
  answer?: string;
  decision?: string;
  /** A plan approved to run in this mode (the worker's plan question). */
  mode?: string;
}

/** Something waiting for the owner (a question, a permission prompt, a plan). */
export interface PendingEntry {
  id: string;
  kind: string;
  messageId?: number;
  html?: string;
  takesText?: boolean;
  question?: AskQuestion;
  index?: number;
  picked?: Set<number>;
  resolve?: (value: OwnerAnswer) => void;
  [key: string]: unknown;
}

/** Options of a permission prompt (the SDK's canUseTool options). */
export interface PermissionOptions extends PermissionDetails {
  signal?: AbortSignal;
  suggestions?: unknown[];
  suppressAlwaysAllowRule?: boolean;
}

/**
 * The owner's answers in the chat (both lanes): questions with buttons (AskUserQuestion), permission prompts with
 * allow / deny buttons, and the registry of everything waiting for the owner (a button press or a text message
 * answers it; it is given up after ANSWER_TIMEOUT_MS or when the tool call is aborted). `onWaiting` runs when
 * something starts waiting (e.g. the worker's progress message says so).
 */
@injectable()
export class Interactions {
  /** Questions, plans and permission prompts waiting for the owner: id → entry. */
  private readonly pending = new Map<string, PendingEntry>();
  private pendingSeq = 0;
  /** The interaction a text message from the owner answers (the newest one that takes text). */
  private textTarget: PendingEntry | null = null;
  /** Runs when something starts waiting. */
  public onWaiting: () => void = () => undefined;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  public newPendingId(): string {
    return `${(++this.pendingSeq).toString(BASE36)}${Math.random().toString(BASE36).slice(2, 6)}`;
  }

  /** Wait for the owner (a button or a text message) with a timeout and the tool call's abort signal. */
  public waitForOwner(entry: PendingEntry, signal?: AbortSignal): Promise<OwnerAnswer> {
    return new Promise((resolve) => {
      const done = (value: OwnerAnswer) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(entry.id);
        if (this.textTarget === entry)
          this.textTarget = [...this.pending.values()].reverse().find((e) => e.takesText) ?? null;
        resolve(value);
      };
      const onAbort = () => done({ aborted: true });
      const timer = setTimeout(() => done({ timeout: true }), ANSWER_TIMEOUT_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.resolve = done;
      this.pending.set(entry.id, entry);
      if (entry.takesText) this.textTarget = entry;
      this.onWaiting();
    });
  }

  public giveUpText(result: OwnerAnswer): string {
    return result.aborted
      ? this.i18n.t('chat.giveUpCancelled')
      : this.i18n.t('chat.giveUpTimeout', { minutes: ANSWER_TIMEOUT_MS / MINUTE_MS });
  }

  /** AskUserQuestion: every question as a message with buttons; returns the tool's updated input with answers. */
  public async askQuestions(
    input: { questions?: AskQuestion[]; [key: string]: unknown },
    signal?: AbortSignal
  ): Promise<PermissionAnswer> {
    const questions = Array.isArray(input.questions) ? input.questions : [];
    const answers: Record<string, string> = {};
    for (const [index, question] of questions.entries()) {
      const id = this.newPendingId();
      const html = questionHtml(this.i18n, question, index, questions.length);
      const sent = await this.chat.sayHtml(html, questionKeyboard(this.i18n, id, index, question));
      const entry: PendingEntry = {
        id,
        kind: 'q',
        question,
        index,
        html,
        messageId: sent?.message_id,
        picked: new Set(),
        // A buttons-only question never takes the owner's next text message as its answer
        takesText: !question.buttonsOnly,
      };
      const result = await this.waitForOwner(entry, signal);
      if (result.aborted || result.timeout) {
        if (entry.messageId)
          await this.chat.editHtml(entry.messageId, `${html}\n\n${this.giveUpText(result)}`);
        return {
          behavior: 'deny',
          message: result.aborted
            ? 'Cancelled.'
            : 'The owner did not answer in time; ask again later.',
        };
      }
      answers[question.question] = String(result.answer);
      if (entry.messageId)
        await this.chat.editHtml(
          entry.messageId,
          `${html}\n\n✅ <b>${escapeHtml(result.answer)}</b>`
        );
    }
    return { behavior: 'allow', updatedInput: { ...input, answers } };
  }

  /** A question's button: an option (single choice answers, multi-select toggles), "done" or "own answer". */
  public async onQuestionButton(entry: PendingEntry, value: string): Promise<void> {
    const [, choice] = value.split('.');
    const question = entry.question as AskQuestion;
    const picked = entry.picked ?? new Set<number>();
    if (choice === 'own') {
      if (question.buttonsOnly) return;
      this.textTarget = entry;
      if (entry.messageId)
        await this.chat.editHtml(
          entry.messageId,
          `${entry.html}\n\n${this.i18n.t('chat.writeAnswer')}`
        );
      return;
    }
    if (choice === 'done') {
      const labels = question.options.filter((_, i) => picked.has(i)).map((o) => o.label);
      if (!labels.length) return;
      entry.resolve?.({ answer: labels.join(', ') });
      return;
    }
    const option = question.options[Number(choice)];
    if (!option) return;
    if (!question.multiSelect) {
      entry.resolve?.({ answer: option.label });
      return;
    }
    const i = Number(choice);
    if (picked.has(i)) picked.delete(i);
    else picked.add(i);
    if (entry.messageId) {
      await this.chat.editButtons(
        entry.messageId,
        questionKeyboard(this.i18n, entry.id, Number(entry.index), question, picked)
      );
    }
  }

  /** A permission prompt (manual mode, auto's undecided calls, plan mode): the action with allow / deny buttons. */
  public async askPermission(
    toolName: string,
    input: Record<string, unknown>,
    options: PermissionOptions
  ): Promise<PermissionAnswer> {
    const id = this.newPendingId();
    const html = permissionHtml(this.i18n, toolName, input, options);
    const canAlways = !options.suppressAlwaysAllowRule && Boolean(options.suggestions?.length);
    const sent = await this.chat.sayHtml(html, permissionKeyboard(this.i18n, id, canAlways));
    const entry: PendingEntry = {
      id,
      kind: 'perm',
      html,
      messageId: sent?.message_id,
      takesText: true,
    };
    const result = await this.waitForOwner(entry, options.signal);
    const close = async (status: string) => {
      if (entry.messageId) await this.chat.editHtml(entry.messageId, `${html}\n\n${status}`);
    };
    if (result.aborted || result.timeout) {
      await close(this.giveUpText(result));
      return {
        behavior: 'deny',
        message: 'The owner did not answer the permission prompt.',
        interrupt: result.timeout,
      };
    }
    if (result.decision === 'allow' || result.decision === 'always') {
      await close(
        this.i18n.t(result.decision === 'always' ? 'chat.allowedForSession' : 'chat.allowed')
      );
      return {
        behavior: 'allow',
        updatedInput: input,
        // Claude Code's suggestions usually target localSettings: kept for this session only, as the button says
        ...(result.decision === 'always'
          ? {
              updatedPermissions: (options.suggestions ?? []).map((rule) => ({
                ...(rule as Record<string, unknown>),
                destination: 'session',
              })),
            }
          : {}),
      };
    }
    if (result.answer) {
      await close(this.i18n.t('chat.declinedWith', { answer: escapeHtml(result.answer) }));
      return { behavior: 'deny', message: `The owner declined this and said: ${result.answer}` };
    }
    await close(this.i18n.t('chat.declined'));
    return { behavior: 'deny', message: 'The owner declined this action.' };
  }

  /** Text answers go to a pending question only without photos / files (those are delivered as a message). */
  public answersPending(message: IncomingMessage): boolean {
    return (
      Boolean(this.textTarget) &&
      (message.attachments ?? []).every((a) => a.kind === 'voice' || a.kind === 'audio')
    );
  }

  /** The entry a text message answers now (the newest one that takes text), or null. */
  public getTextTarget(): PendingEntry | null {
    return this.textTarget;
  }

  /** True while a question or a permission prompt waits for the owner (no "typing…" then). */
  public waitingForOwner(): boolean {
    return this.pending.size > 0;
  }

  /** Make `entry` the one a text message answers (e.g. "own answer", "revise"). */
  public setTextTarget(entry: PendingEntry | null): void {
    this.textTarget = entry;
  }

  /** A waiting entry by id (a button's callback), or undefined. */
  /**
   * The pending question / prompt a button belongs to; a stale one (answered, given up or from an earlier run) loses
   * its buttons and the owner is told, then null.
   */
  public async pendingForButton(
    messageId: number,
    kind: string,
    id: string
  ): Promise<PendingEntry | null> {
    const entry = this.pending.get(id);
    if (entry && entry.kind === kind) return entry;
    await this.chat.editButtons(messageId);
    await this.chat.say(this.i18n.t('chat.questionStale'));
    return null;
  }

  public getPending(id: string): PendingEntry | undefined {
    return this.pending.get(id);
  }

  /** Give up everything waiting (the session ends): each tool call gets "aborted". */
  public abortAll(): void {
    for (const entry of [...this.pending.values()]) entry.resolve?.({ aborted: true });
  }

  /** The owner's text (already transcribed) answers the entry text messages go to now. */
  public answerText(text: string): void {
    const entry = this.textTarget;
    if (!entry || !text) return;
    entry.resolve?.(entry.kind === 'perm' ? { decision: 'deny', answer: text } : { answer: text });
  }
}
