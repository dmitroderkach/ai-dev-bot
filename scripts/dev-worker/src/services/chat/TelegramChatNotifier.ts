import { inject, injectable } from '../../di/decorators';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { ChatNotifier } from '../../core/ChatNotifier';

/** The failure reports' chat lines through the owner's chat (bound by the lanes in place of the silent base). */
@injectable()
export class TelegramChatNotifier extends ChatNotifier {
  constructor(@inject(TelegramClient) private readonly telegram: TelegramClient) {
    super();
  }

  public override async notify(text: string): Promise<void> {
    await this.telegram.send(text);
  }
}
