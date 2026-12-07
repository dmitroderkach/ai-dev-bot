import { createHash } from 'node:crypto';
import { inject, injectable } from '../../di/decorators';
import { StateStore } from '../../clients/aws/StateStore';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { BOT_COMMANDS } from '../../constants/botCommands';
import { FAST_LANE } from '../../constants/fastLane';
import type { Language } from '../../constants/i18n';
import { LIMIT_SIMULATION } from '../../constants/limits';
import { BestEffort } from '../../core/BestEffort';
import { catalogueOf } from '../../i18n/catalogues';
import { LimitSimulationScope } from '../limits/LimitSimulationScope';

/** One entry of a Telegram command menu. */
export interface MenuCommand {
  command: string;
  description: string;
}

/** The owner chat's menu set last (FAST_LANE.CHAT_MENU_KEY): a hash of it. */
export interface ChatMenuRecord {
  hash?: string;
}

/**
 * The command menu in a chat language (its catalogue's `menu.<command>`); `simulation`: with the limit simulation's
 * `/simlimit` last (the template's own stack only: LIMIT_SIMULATION).
 */
export function botCommands(language: Language, simulation = false): MenuCommand[] {
  const catalogue = catalogueOf(language);
  const commands = BOT_COMMANDS.map(({ command }) => ({
    command,
    description: catalogue[`menu.${command}`] as string,
  }));
  if (!simulation) return commands;
  return [
    ...commands,
    { command: LIMIT_SIMULATION.COMMAND, description: catalogue['menu.simlimit'] as string },
  ];
}

/** A hash of a menu (its commands and descriptions, in order): the same menu, the same hash. */
export function menuHash(commands: MenuCommand[]): string {
  return createHash('sha256').update(JSON.stringify(commands)).digest('hex');
}

/**
 * The bot's command menu of the owner's chat (both lanes): set in the chat language (`/language`, and by the fast lane
 * when the menu it would set is not the one set last: FastLaneChatMenu) with a chat-scoped menu (`scope: chat`), so it
 * follows the chat language and not the language of the owner's Telegram app. The bot has no default menu
 * (TelegramSetup removes the one earlier versions set, and asks the fast lane for this check after a deploy). In the
 * template's own stack the chat menu also has `/simlimit` (LimitSimulationScope). Each menu set is recorded (a hash of it,
 * FAST_LANE.CHAT_MENU_KEY, best effort), so the fast lane's check sets it again only once it changed. A failed call
 * throws (TelegramApiError): the caller runs it best effort.
 */
@injectable()
export class ChatMenu {
  constructor(
    @inject(TelegramClient) private readonly telegram: TelegramClient,
    @inject(LimitSimulationScope) private readonly simulation: LimitSimulationScope,
    @inject(StateStore) private readonly store: StateStore,
    @inject(BestEffort) private readonly bestEffort: BestEffort
  ) {}

  /** The owner chat's menu in `language`, as `set` sets it. */
  public commands(language: Language): MenuCommand[] {
    return botCommands(language, this.simulation.enabled);
  }

  /** The menu in `language` is the one set last (as recorded: none recorded, or unreadable, is not). */
  public async isCurrent(language: Language): Promise<boolean> {
    const stored = await this.store.getJson<ChatMenuRecord>(FAST_LANE.CHAT_MENU_KEY);
    return stored?.hash === menuHash(this.commands(language));
  }

  /** Set the owner chat's menu in `language`, and record it. */
  public async set(language: Language): Promise<void> {
    const commands = this.commands(language);
    await this.telegram.call(
      'setMyCommands',
      { commands, scope: { type: 'chat', chat_id: this.telegram.chat } },
      { chat: false }
    );
    const hash = menuHash(commands);
    // A conditional write: the other lane may record the same menu meanwhile
    await this.bestEffort.run(
      { reason: 'command menu recorded', service: 'S3', operation: 'putObject' },
      () =>
        this.store.update(FAST_LANE.CHAT_MENU_KEY, (text) =>
          text && (JSON.parse(text) as ChatMenuRecord).hash === hash
            ? null
            : JSON.stringify({ hash } satisfies ChatMenuRecord)
        )
    );
  }
}
