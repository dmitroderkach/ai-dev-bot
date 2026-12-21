import { injectable } from '../../di/decorators';
import type { VoiceTrigger } from '../../utils/voice/VoiceMode';

/**
 * What each message sent into the Claude session is answered as (both lanes): the owner's voice message ('voice'), a
 * written one ('text'), or null for a note of the lane. The trigger belongs to the message (its uuid), not to the lane:
 * a message sent while Claude works may be read by the running turn or get a turn of its own, and only the turn's
 * result says which (`user_message_uuids`, answeredMessages). So a trigger is taken with the answer that covers its
 * message, never with an earlier or a later one.
 */
@injectable()
export class VoiceTriggers {
  /** The messages no result has named yet, in the order they were sent. */
  private readonly waiting = new Map<string, VoiceTrigger | null>();

  /** A message went to Claude (at the same moment: nothing may be awaited between the two). */
  public sent(uuid: string, trigger: VoiceTrigger | null): void {
    this.waiting.set(uuid, trigger);
  }

  /** The trigger of the answer that covers these messages: voice wins; null when no message of the owner is in it. */
  public take(uuids: readonly string[]): VoiceTrigger | null {
    let taken: VoiceTrigger | null = null;
    for (const uuid of uuids) {
      const trigger = this.waiting.get(uuid) ?? null;
      this.waiting.delete(uuid);
      if (trigger && taken !== 'voice') taken = trigger;
    }
    return taken;
  }

  /**
   * A turn was cut off by the next message, unanswered: that message's answer is for its messages too, so a voice
   * trigger goes to the first message still waiting (none waiting: no answer is coming, it ends here).
   */
  public passOn(trigger: VoiceTrigger | null): void {
    const next = this.waiting.keys().next();
    if (trigger === 'voice' && !next.done) this.waiting.set(next.value, trigger);
  }

  /** The session is gone: only the messages it has not read (`unread`) can still be answered. */
  public keepOnly(unread: readonly string[]): void {
    for (const uuid of [...this.waiting.keys()])
      if (!unread.includes(uuid)) this.waiting.delete(uuid);
  }
}
