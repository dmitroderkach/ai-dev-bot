import type { PlainTextKey } from '../i18n/catalogues';

/** Worker modes (the owner's names) → SDK permission handling, with what each does. `bypass` is the default. */
export const MODES: Record<string, { emoji: string; label: string; about: PlainTextKey }> = {
  bypass: { emoji: '🚀', label: 'bypass', about: 'settings.modeAboutBypass' },
  auto: { emoji: '🤖', label: 'auto', about: 'settings.modeAboutAuto' },
  manual: { emoji: '✋', label: 'manual', about: 'settings.modeAboutManual' },
  plan: { emoji: '📋', label: 'plan', about: 'settings.modeAboutPlan' },
};
export const DEFAULT_MODE = 'bypass';

/** Voice reply modes of `/voice` with what each does (a phrase). */
export const VOICE_MODE_ABOUT: Record<string, PlainTextKey> = {
  auto: 'settings.voiceModeAuto',
  on: 'settings.voiceModeOn',
  off: 'settings.voiceModeOff',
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

/** Lane names of the settings buttons (`f` / `w` in callback data): the emoji and the name (a phrase). */
export const LANES: Record<LaneCode, { emoji: string; name: PlainTextKey }> = {
  f: { emoji: '⚡', name: 'settings.laneFastLane' },
  w: { emoji: '🛠', name: 'settings.laneWorker' },
};

/** callback_data of the fast lane's buttons starts with this; dev-bot routes such presses to the fast lane. */
export const CALLBACK_PREFIX = 'f|';

/** Telegram limits button text to 64 characters; labels are kept shorter for a phone anyway. */
export const BUTTON_TEXT_MAX = 60;
