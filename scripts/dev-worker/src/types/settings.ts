import type { Language } from '../constants/i18n';

/** The fast lane's own settings (state/settings.json `fastLane`). */
export interface FastLaneSettings {
  model: string;
  effort: string | null;
  autoCompactWindow: number | null;
}

/** The worker's settings (state/settings.json `worker`). */
export interface WorkerSettings {
  model: string;
  effort: string | null;
  mode: string;
  autoCompactWindow: number | null;
}

/** Settings of both lanes (state/settings.json `shared`). */
export interface SharedSettings {
  timeZone: string;
  /** The chat language (`/language`; English when none was chosen). */
  language: Language;
  voiceMode?: string;
  voiceName?: string;
  voiceModel?: string;
}

/** Every setting with its fallback (resolveSettings). */
export interface ResolvedSettings {
  fastLane: FastLaneSettings;
  worker: WorkerSettings;
  shared: SharedSettings;
}

/** state/settings.json as stored (sections may be partial or missing). */
export interface SettingsFile {
  fastLane?: Record<string, unknown>;
  worker?: Record<string, unknown>;
  shared?: Record<string, unknown>;
  [section: string]: Record<string, unknown> | undefined;
}

/** The worker's old state/meta.json (its settings before settings.json; the pinned status id). */
export interface MetaFile {
  mode?: string;
  model?: string;
  effort?: string | null;
  timeZone?: string;
  voiceMode?: string;
  voiceName?: string;
  voiceModel?: string;
  language?: string;
  autoCompactWindow?: number | null;
  statusMessageId?: number | null;
  [key: string]: unknown;
}

/** A setting change as a control message carries it (validControl). */
export interface ControlPatch {
  model?: string;
  effort?: string | null;
  mode?: string;
  timeZone?: string;
  voiceMode?: string;
  voiceName?: string;
  voiceModel?: string;
  language?: Language;
  stopTask?: string;
  autoCompactWindow?: number | null;
}

/** The auto-compact window in force from getContextUsage. */
export interface ContextWindow {
  window: number;
  source: string | null;
  threshold: number | null;
}

/** The part of the SDK's getContextUsage the lanes read. */
export interface ContextUsage {
  /** The model the session runs on, resolved (`claude-opus-5-6` for the alias `opus`). */
  model?: string;
  percentage: number;
  totalTokens?: number;
  rawMaxTokens?: number;
  autocompactSource?: string;
  autoCompactThreshold?: number;
}
