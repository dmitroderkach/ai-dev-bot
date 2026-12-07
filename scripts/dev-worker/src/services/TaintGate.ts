import { inject, injectable } from '../di/decorators';
import { Translator } from '../i18n/Translator';
import type { AskQuestion } from '../types/chat';
import { Interactions } from './chat/Interactions';

const DESCRIPTION_MAX = 600;

/** What the gate answers when the owner did not confirm. */
export const NOT_CONFIRMED =
  'Not done: this turn read untrusted text (web / logs), and the owner did not confirm the action. Tell the owner.';

/**
 * The taint gate of the fast lane: once a turn took in untrusted text (a web page summary, log text), the action tools
 * of that turn (hand_over, stop_worker, a one-off schedule_add, the gated tools) run only after the owner's button, so
 * a page or a log line cannot start work, stop the worker or plant a scheduled task. Enforced here, in the handler,
 * not by the prompt. `newTurn()` at the start of each owner turn.
 */
@injectable()
export class TaintGate {
  private sourceList: string[] = [];

  constructor(
    @inject(Interactions) private readonly interactions: Interactions,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  public newTurn(): void {
    this.sourceList = [];
  }

  public taint(source: string): void {
    if (!this.sourceList.includes(source)) this.sourceList.push(source);
  }

  public tainted(): boolean {
    return this.sourceList.length > 0;
  }

  public sources(): string[] {
    return [...this.sourceList];
  }

  /** Runs `run()` directly when the turn is clean; otherwise only after the owner's yes. */
  public async guard<T>(description: string, run: () => Promise<T>): Promise<T | string> {
    if (!this.sourceList.length) return run();
    const yes = await this.confirm(description, [...this.sourceList]);
    if (!yes) return NOT_CONFIRMED;
    return run();
  }

  /** The owner's yes: a question with buttons only (the owner's next text message stays a message). */
  private async confirm(description: string, sources: string[]): Promise<boolean> {
    const yes = this.i18n.t('chat.taintYes');
    const question: AskQuestion = {
      question: this.i18n.t('chat.taintQuestion', {
        sources: sources.join(', '),
        action: String(description).slice(0, DESCRIPTION_MAX),
      }),
      header: this.i18n.t('chat.taintHeader'),
      multiSelect: false,
      buttonsOnly: true,
      options: [
        { label: yes, description: this.i18n.t('chat.taintYesAbout') },
        { label: this.i18n.t('chat.taintNo'), description: this.i18n.t('chat.taintNoAbout') },
      ],
    };
    const result = await this.interactions.askQuestions({ questions: [question] });
    return (
      result.behavior === 'allow' &&
      (result.updatedInput?.answers as Record<string, string> | undefined)?.[question.question] ===
        yes
    );
  }
}
