/** Worker modes (the owner's names) → SDK permission handling. `bypass` is the default. */
export const MODES: Record<string, { emoji: string; label: string; about: string }> = {
  bypass: { emoji: '🚀', label: 'bypass', about: 'без перевірок, дозволено все' },
  auto: { emoji: '🤖', label: 'auto', about: 'класифікатор: безпечне сам, ризиковане питає' },
  manual: { emoji: '✋', label: 'manual', about: 'кожна дія зі змінами на підтвердження' },
  plan: { emoji: '📋', label: 'plan', about: 'тільки читаю й аналізую, в кінці план' },
};
export const DEFAULT_MODE = 'bypass';

/** Voice reply modes of `/voice` with what each does. */
export const VOICE_MODE_ABOUT: Record<string, string> = {
  auto: 'на твої голосові',
  on: 'на кожну відповідь',
  off: 'ніколи',
};

/**
 * Speech models of `/voice` (Google Cloud Text-to-Speech): Chirp 3 HD voices (`uk-UA-Chirp3-HD-<voice>`) or a
 * Gemini-TTS model (`modelName`, the same voice names, a style prompt).
 */
export const VOICE_MODELS: Record<string, { label: string; model: string | null }> = {
  chirp3: { label: 'Chirp 3 HD', model: null },
  flash: { label: 'Gemini 2.5 Flash', model: 'gemini-2.5-flash-tts' },
  pro: { label: 'Gemini 2.5 Pro', model: 'gemini-2.5-pro-tts' },
  flash31: { label: 'Gemini 3.1 Flash (preview)', model: 'gemini-3.1-flash-tts-preview' },
};

/** Effort levels of Claude Code (`/effort`); a model may support fewer. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** A lane in callback data: `f` the fast lane, `w` the worker. */
export type LaneCode = 'f' | 'w';

/** Lane names of the settings buttons (`f` / `w` in callback data). */
export const LANES: Record<LaneCode, { emoji: string; name: string }> = {
  f: { emoji: '⚡', name: 'Лямбда (швидка смуга)' },
  w: { emoji: '🛠', name: 'Робочий воркер' },
};

/** callback_data of the fast lane's buttons starts with this; dev-bot routes such presses to the fast lane. */
export const CALLBACK_PREFIX = 'f|';

/** Telegram limits button text to 64 characters; labels are kept shorter for a phone anyway. */
export const BUTTON_TEXT_MAX = 60;
