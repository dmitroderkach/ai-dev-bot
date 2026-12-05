import { injectable } from '../di/decorators.js';

/**
 * Sends a short service line to the owner's chat (the failure reports). The base class sends nothing; the processes
 * bind their Telegram-backed notifier (or a test double) in the container. Implementations throw when the line could
 * not be sent; FailureReporter never reports that failure through the chat again.
 */
@injectable()
export class ChatNotifier {
  public async notify(_text: string): Promise<void> {
    // No chat in this process (a CLI): the log line and the metric are the report
  }
}
