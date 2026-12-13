import { describe, expect, it } from 'vitest';
import { VOICE_MODEL_ALIASES, VOICE_MODELS } from '../../../constants/chat';
import { voiceModelKey } from '../VoiceModels';

describe('voiceModelKey', () => {
  it('a current key is itself', () => {
    for (const key of Object.keys(VOICE_MODELS)) expect(voiceModelKey(key)).toBe(key);
  });

  it('a retired key (2.5 Flash / Pro, 3.1 Flash preview) is its Gemini 3.8 replacement', () => {
    expect(voiceModelKey('flash')).toBe('lite38');
    expect(voiceModelKey('pro')).toBe('flash38');
    expect(voiceModelKey('flash31')).toBe('lite38');
    for (const replacement of Object.values(VOICE_MODEL_ALIASES))
      expect(VOICE_MODELS[replacement].model).toMatch(/^gemini-3\.8-/);
  });

  it('anything else is null (never a key of the object prototype)', () => {
    expect(voiceModelKey('gemini-9')).toBeNull();
    expect(voiceModelKey('toString')).toBeNull();
    expect(voiceModelKey(undefined)).toBeNull();
    expect(voiceModelKey(3)).toBeNull();
  });
});
