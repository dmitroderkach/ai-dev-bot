import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../../di/decorators';
import { WORKER, WORKER_KEYS } from '../../../constants/worker';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../services/chat/OwnerTimeZone';
import { readPlainFile } from '../../../utils/Isolation';
import { escapeHtml, planTitle } from '../../../utils/telegram/TelegramFormat';
import { WorkerPaths } from '../session/WorkerPaths';

/** A saved plan as `/plans` lists it. */
export interface SavedPlan {
  name: string;
  title: string;
  decision: string;
  version?: string;
  when: string;
}

/**
 * The plans of plan mode kept in Claude's home (synced with S3 `plans/`): `/plans` with a button per plan that sends
 * its file, and the index of saved plans in the system prompt of every session.
 */
@injectable()
export class SavedPlans {
  /** The list `/plans` showed last (its buttons send a plan by index). */
  private listed: SavedPlan[] = [];

  constructor(
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(Chat) private readonly chat: Chat,
    @inject(OwnerTimeZone) private readonly zone: OwnerTimeZone,
    @inject(Translator) private readonly i18n: Translator
  ) {}

  /** The saved plans, newest first. */
  public list(): SavedPlan[] {
    const dir = this.paths.plansDir;
    if (!existsSync(dir)) return [];
    return (
      readdirSync(dir)
        .filter((name) => name.endsWith('.md'))
        // "<date>-<title>.md" before "<date>-<title>-v2.md": compared without the extension
        .sort((a, b) => (a.slice(0, -3) < b.slice(0, -3) ? 1 : -1))
        .map((name) => {
          let text: string;
          try {
            text = readPlainFile(join(dir, name), 'utf8');
          } catch {
            // Not a plain file (a symlink): not read with the worker's rights
            text = '';
          }
          const decision = /_Decision \([^)]*\): (.*)_\s*$/.exec(text)?.[1] ?? 'not decided';
          const version = /-v(\d+)\.md$/.exec(name)?.[1];
          const [, day, hour, minute] = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)/.exec(name) ?? [];
          const when = day
            ? new Date(`${day}T${hour}:${minute}:00Z`).toLocaleString(this.i18n.locale, {
                timeZone: this.zone.get(),
                dateStyle: 'short',
                timeStyle: 'short',
              })
            : '';
          return { name, title: planTitle(this.i18n, text), decision, version, when };
        })
    );
  }

  /** `/plans`: the newest plans with a button each that sends the plan file. */
  public async report(): Promise<void> {
    this.listed = this.list().slice(0, WORKER.PLANS_LIST_MAX);
    if (!this.listed.length) {
      await this.chat.say(this.i18n.t('worker.noPlans'));
      return;
    }
    const lines = this.listed.map(
      (plan, i) =>
        `<b>${i + 1}.</b> ${escapeHtml(plan.title)}${plan.version ? ` · v${plan.version}` : ''}\n<i>${escapeHtml(plan.when)} · ${escapeHtml(plan.decision)}</i>`
    );
    await this.chat.sayHtml(
      this.i18n.t('worker.plansHeader', {
        prefix: WORKER_KEYS.PLANS_PREFIX,
        lines: lines.join('\n'),
      }),
      {
        inline_keyboard: [
          this.listed.map((_, i) => ({ text: String(i + 1), callback_data: `plans:${i}` })),
        ],
      }
    );
  }

  /** A button of `/plans`: the plan's file to the chat. */
  public async send(index: number): Promise<void> {
    const plan = this.listed[index];
    const path = plan ? join(this.paths.plansDir, plan.name) : '';
    if (!plan || !existsSync(path)) {
      await this.chat.say(this.i18n.t('worker.planGone'));
      return;
    }
    await this.chat.sendFile(path);
  }

  /** The index of saved plans for the system prompt of every session (the files are in the plans directory). */
  public promptNote(): string {
    const plans = this.list().slice(0, WORKER.PLANS_PROMPT_MAX);
    if (!plans.length) return '';
    const dir = this.paths.plansDir;
    return [
      '',
      '## Saved plans',
      '',
      `Plans from earlier plan-mode sessions, saved by the worker (S3 \`${WORKER_KEYS.PLANS_PREFIX}\`, local copies in ${dir}), newest first, with the owner's decision. Read one when the owner refers to it or when work continues an earlier plan:`,
      ...plans.map((plan) => `- ${dir}/${plan.name}: ${plan.title} (${plan.decision})`),
    ].join('\n');
  }
}
