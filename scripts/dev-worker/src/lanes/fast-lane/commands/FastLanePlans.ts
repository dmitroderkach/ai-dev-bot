import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../../di/decorators';
import { StateStore } from '../../../clients/aws/StateStore';
import { STATE_KEYS } from '../../../constants/state';
import { Config } from '../../../core/Config';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { escapeHtml, planTitle } from '../../../utils/telegram/TelegramFormat';

const PLANS_LIST_MAX = 10;
const DECISION_STAMP_CHARS = 16;

/**
 * `/plans` in the fast lane: the newest saved plans of the state bucket (title, date, decision) with a button each
 * (`plans:<index>`) that sends the plan file.
 */
@injectable()
export class FastLanePlans {
  private readonly inboxDir: string;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(StateStore) private readonly store: StateStore,
    @inject(Translator) private readonly i18n: Translator,
    @inject(Config) config: Config
  ) {
    this.inboxDir = config.string('CHAT_INBOX_DIR', '/tmp/inbox');
  }

  private async plansListed(): Promise<string[]> {
    const keys = (await this.store.list(STATE_KEYS.PLANS_PREFIX)).filter((key) =>
      key.endsWith('.md')
    );
    return keys
      .map((key) => key.slice(STATE_KEYS.PLANS_PREFIX.length))
      .sort((a, b) => (a.slice(0, -3) < b.slice(0, -3) ? 1 : -1))
      .slice(0, PLANS_LIST_MAX);
  }

  /** `/plans`: the list with a button per plan. */
  public async report(): Promise<void> {
    const names = await this.plansListed();
    if (!names.length) {
      await this.chat.say(this.i18n.t('commands.noPlans'));
      return;
    }
    const texts = await Promise.all(
      names.map(async (name) => (await this.store.get(`${STATE_KEYS.PLANS_PREFIX}${name}`)) ?? '')
    );
    const lines = names.map((name, i) => {
      const title = planTitle(this.i18n, texts[i]) || name;
      const decision = texts[i].match(/_Decision \([^)]*\): (.*)_\s*$/)?.[1] ?? 'not decided';
      return `<b>${i + 1}.</b> ${escapeHtml(title)}\n<i>${escapeHtml(name.slice(0, DECISION_STAMP_CHARS).replace('T', ' '))} · ${escapeHtml(decision)}</i>`;
    });
    await this.chat.sayHtml(
      `${this.i18n.t('commands.plansHeader', { prefix: STATE_KEYS.PLANS_PREFIX })}\n\n${lines.join('\n')}`,
      {
        inline_keyboard: [
          names.map((_, i) => ({ text: String(i + 1), callback_data: `plans:${i}` })),
        ],
      }
    );
  }

  /** A plan button: the plan file of that place in the list (gone meanwhile: said so). */
  public async send(index: number): Promise<void> {
    const name = (await this.plansListed())[index];
    if (!name) {
      await this.chat.say(this.i18n.t('commands.planGone'));
      return;
    }
    const path = join(this.inboxDir, name.replace(/[^\w.-]/g, '_'));
    mkdirSync(this.inboxDir, { recursive: true });
    writeFileSync(path, (await this.store.get(`${STATE_KEYS.PLANS_PREFIX}${name}`)) ?? '');
    await this.chat.sendFile(path);
  }
}
