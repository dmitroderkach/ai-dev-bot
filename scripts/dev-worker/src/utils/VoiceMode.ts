/** The voice reply mode (/voice): whether an answer goes out as a voice message too. */

/**
 * Whether an answer goes out as a voice message too, decided when it is sent, with the voice mode of that moment:
 * `on` = every answer; `auto` = only the answer to the owner's voice message; `off` = never. trigger: 'voice' / 'text'
 * = the owner's message this answer is for, null = no message of the owner.
 */
export function voiceReplyWanted(mode: string, trigger: string | null): boolean {
  if (mode === 'on') return true;
  if (mode === 'auto') return trigger === 'voice';
  return false;
}
