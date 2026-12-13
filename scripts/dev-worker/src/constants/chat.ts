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
 * Speech models of `/voice` (a saved `voiceModel` is one of the keys): Chirp 3 HD voices on Cloud Text-to-Speech
 * (`uk-UA-Chirp3-HD-<voice>`, `model` null) or a Gemini 3.8 TTS model on Vertex AI generateContent (the same voice
 * names, a style direction; GeminiSpeechClient.synthesize), with what each is like (a phrase, `/voice`).
 */
export const VOICE_MODELS: Record<
  string,
  { label: string; model: string | null; about: PlainTextKey }
> = {
  chirp3: { label: 'Chirp 3 HD', model: null, about: 'settings.voiceModelChirp3' },
  flash38: {
    label: 'Gemini 3.8 Flash',
    model: 'gemini-3.8-flash-tts',
    about: 'settings.voiceModelFlash38',
  },
  lite38: {
    label: 'Gemini 3.8 Flash-Lite',
    model: 'gemini-3.8-flash-lite-tts',
    about: 'settings.voiceModelLite38',
  },
};

/**
 * Keys of retired speech models (Cloud Text-to-Speech's Gemini-TTS; Google's notice of 2026-12-09: 3.1 Flash preview
 * closed to new and inactive projects from 2027-01-28 and gone from 2027-02-28, 2.5 Flash / Pro gone from 2027-06-15)
 * → the 3.8 model that replaces each, so a saved `voiceModel` keeps working (Google's migration guide: Flash-Lite for
 * 3.1 Flash and everyday speech, Flash where fidelity matters). Never shown as buttons.
 */
export const VOICE_MODEL_ALIASES: Record<string, string> = {
  flash: 'lite38',
  pro: 'flash38',
  flash31: 'lite38',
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
