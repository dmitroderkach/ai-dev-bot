import { inject, injectable } from '../di/decorators';
import type { LaneCode } from '../constants/chat';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { Translator } from '../i18n/Translator';
import { Chat } from '../services/chat/Chat';
import { keepPending } from '../utils/claude/CompactText';
import { compactKeyboard } from '../utils/settings/SettingsKeyboards';
import { escapeHtml, type ParsedCallback } from '../utils/telegram/TelegramFormat';

/** Callback data kind of the lane switch: `cmp:<lane>[:<token>]`. */
export const COMPACT_KIND = 'cmp';
const INSTRUCTIONS_SHOWN = 300;

/**
 * `/compact` [instructions] for both parts: the same lane switch as `/model`, `/effort`, `/mode`. The command asks
 * whose context to compact with a button per part (`⚡ Fast lane` / `🛠 Worker`); the press runs the lane's
 * `compactLane(lane, instructions)`. The instructions stay with the question (a short token in the button, the text
 * in this process), so a press compacts with them; a question whose instructions are gone is refused rather than
 * compacting without them.
 */
@injectable()
export class CompactCommand {
  private readonly logger: Logger;
  /** token -> instructions of the questions sent by this process. */
  private readonly pending = new Map<string, string>();
  /** Compacts a lane's context (set by the lane: `f` the fast lane, `w` the worker). */
  public compactLane: (lane: LaneCode, instructions: string) => Promise<unknown> = async () =>
    undefined;

  constructor(
    @inject(Chat) private readonly chat: Chat,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('CompactCommand');
  }

  /** `/compact [instructions]`: the question with the lane switch. */
  public async handleCommand(argument?: string): Promise<void> {
    const instructions = String(argument ?? '').trim();
    const token = instructions ? keepPending(this.pending, instructions) : null;
    const lines = [this.i18n.t('settings.compactWhose')];
    if (instructions) {
      const shown =
        instructions.length > INSTRUCTIONS_SHOWN
          ? `${instructions.slice(0, INSTRUCTIONS_SHOWN - 1)}…`
          : instructions;
      lines.push(this.i18n.t('settings.compactKeep', { instructions: escapeHtml(shown) }));
    }
    await this.chat.sayHtml(lines.join('\n'), compactKeyboard(this.i18n, token));
  }

  /** A press of the lane switch (callback data parsed); false for any other button. */
  public async handleCallback(
    messageId: number,
    { kind, id, value }: ParsedCallback
  ): Promise<boolean> {
    if (kind !== COMPACT_KIND) return false;
    await this.chat.editButtons(messageId);
    if (id !== 'f' && id !== 'w') {
      await this.chat.say(this.i18n.t('settings.compactGone'));
      return true;
    }
    let instructions = '';
    if (value) {
      const kept = this.pending.get(value);
      if (kept === undefined) {
        this.logger.info(`compact: instructions of ${value} are gone`);
        await this.chat.say(this.i18n.t('settings.compactGone'));
        return true;
      }
      instructions = kept;
      this.pending.delete(value);
    }
    await this.compactLane(id, instructions);
    return true;
  }
}
