/** The voice reply mode (/voice): whether an answer goes out as a voice message too. */
import type { IncomingMessage } from '../../types/chat';

/** What an owner's message was: spoken or written (it decides how its answer goes out). */
export type VoiceTrigger = 'voice' | 'text';

/** A voice message, or a hand-over of one (the fast lane transcribed it and marks it `spoken`). */
export function spokenMessage(message: IncomingMessage): boolean {
  return (
    (message.attachments ?? []).some((a) => a.kind === 'voice') ||
    (message.handover === true && message.spoken === true)
  );
}

/** The trigger of an answer to these messages: one spoken message makes it a voice one. */
export function triggerOf(messages: readonly IncomingMessage[]): VoiceTrigger {
  return messages.some(spokenMessage) ? 'voice' : 'text';
}

/**
 * Whether an answer goes out as a voice message too, decided when it is sent, with the voice mode of that moment:
 * `on` = every answer; `auto` = only the answer to the owner's voice message; `off` = never. trigger: 'voice' / 'text'
 * = the owner's message this answer is for, null = no message of the owner.
 */
export function voiceReplyWanted(mode: string, trigger: VoiceTrigger | null): boolean {
  if (mode === 'on') return true;
  if (mode === 'auto') return trigger === 'voice';
  return false;
}
