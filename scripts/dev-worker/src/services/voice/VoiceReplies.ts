import { inject, injectable } from '../../di/decorators';
import { BestEffort } from '../../core/BestEffort';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../chat/Chat';
import { IncomingAssembler } from '../chat/IncomingAssembler';
import { PendingWork } from '../chat/PendingWork';
import { VoiceService } from '../VoiceService';

const ERROR_SHOWN_MAX = 300;

/** The chat line when a voice reply could not be made or sent (both lanes). */
export const voiceFailureText = (i18n: Translator, error: unknown): string =>
  i18n.t('chat.voiceReplyFailed', {
    error: String((error as Error)?.message ?? error).slice(0, ERROR_SHOWN_MAX),
  });

/**
 * Voice replies in the background (both lanes): `enqueue(speech, replyTo)` returns at once (the next message and its
 * text answer never wait for a voice); synthesis starts at once, sending keeps the order of the answers, each voice is
 * a reply to its own text answer and its spoken text is kept for replies to it. Every job runs as pending work, so
 * the lane stays up until it is sent. A failure is told in the chat (critical: the owner expected the voice).
 */
@injectable()
export class VoiceReplies {
  private readonly logger: Logger;
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    @inject(VoiceService) private readonly voice: VoiceService,
    @inject(Chat) private readonly chat: Chat,
    @inject(IncomingAssembler) private readonly incoming: IncomingAssembler,
    @inject(PendingWork) private readonly pending: PendingWork,
    @inject(BestEffort) private readonly bestEffort: BestEffort,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('VoiceReplies');
  }

  public enqueue(speech: string, replyTo: number | null): Promise<void> {
    if (!String(speech ?? '').trim()) return Promise.resolve();
    const previous = this.last;
    const job = this.pending.track(async () => {
      try {
        const audio = await this.voice.synthesizeWithFallback(speech);
        await previous;
        const messageId = await this.chat.sendVoice(audio, undefined, { replyTo });
        await this.incoming.keepVoiceTranscript(messageId, speech);
      } catch (error) {
        this.logger.warn('voice reply failed', { error });
        await this.bestEffort.run(
          { reason: 'voice reply failure line', service: 'Telegram', operation: 'sendMessage' },
          () => this.chat.say(voiceFailureText(this.i18n, error))
        );
      }
    });
    this.last = job;
    return job;
  }
}
