/** The speech model keys of `/voice` as saved (`shared.voiceModel`, button data, control messages). */
import { VOICE_MODEL_ALIASES, VOICE_MODELS } from '../../constants/chat';

/**
 * The VOICE_MODELS key a saved value names: the key itself, the 3.8 model a retired key maps to (VOICE_MODEL_ALIASES),
 * or null for anything else.
 */
export function voiceModelKey(saved: unknown): string | null {
  if (typeof saved !== 'string') return null;
  if (Object.hasOwn(VOICE_MODELS, saved)) return saved;
  return Object.hasOwn(VOICE_MODEL_ALIASES, saved) ? VOICE_MODEL_ALIASES[saved] : null;
}
