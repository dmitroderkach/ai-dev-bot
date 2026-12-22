/**
 * The chat's settings, shared by both lanes: `state/settings.json`, written with conditional writes (ETag) by
 * whichever lane the owner changed it in, so neither overwrites the other.
 *
 *   { fastLane: { model, effort, autoCompactWindow },        the fast lane's own (it reads them at each invocation)
 *     worker:   { model, effort, mode, autoCompactWindow },  the worker's (read at its start; a running worker gets a
 *                                                            control message, the auto-compact window before its turn)
 *     shared:   { timeZone, language, voiceMode, voiceName, voiceModel } }   both lanes
 *
 * Before this file existed the worker kept its settings in `state/meta.json`: a value missing here falls back to it.
 * Control messages: a setting the fast lane changes while the worker runs reaches it as `{ control: { … } }` in its
 * queue (validControl), which the worker applies to the live session without a model turn.
 */
import { DEFAULT_MODE, EFFORT_LEVELS, MODES, type LaneCode } from '../constants/chat';
import { DEFAULT_LANGUAGE, LANGUAGES } from '../constants/i18n';
import { catalogueOf, type PlainTextKey } from '../i18n/catalogues';
import { languageName, validLanguage } from '../i18n/languages';
import type { Translator } from '../i18n/Translator';
import type { ModelChoice } from '../types/chat';
import type {
  ContextUsage,
  ContextWindow,
  ControlPatch,
  MetaFile,
  ResolvedSettings,
  SettingsFile,
} from '../types/settings';
import { validBackgroundTaskId } from './background/BackgroundRecords';
import { isTimeZone } from './settings/TimeZones';
import { voiceModelKey } from './voice/VoiceModels';

export const SETTINGS_KEY = 'state/settings.json';
export const DEFAULT_TIME_ZONE = 'Europe/Warsaw';
export const FAST_LANE_DEFAULTS = { model: 'sonnet', effort: 'low' } as const;
/** The worker's model when nothing is set (the task's CLAUDE_MODEL default). */
export const WORKER_DEFAULT_MODEL = 'opus';
export const VOICE_MODES = ['auto', 'on', 'off'];

/**
 * Claude Code's auto-compact window (`autoCompactWindow`, tokens) per lane: null = Claude Code's own default ("auto").
 * The owner's decision (2026-12-04): the worker 1M, the fast lane auto. Given at session start (`options.settings`); a
 * live `applyFlagSettings` changes nothing on SDK 0.3.332, so a change applies from the lane's next session.
 */
export const AUTO_COMPACT_MIN = 100000;
export const AUTO_COMPACT_MAX = 1000000;
export const AUTO_COMPACT_DEFAULTS = { fastLane: null, worker: 1000000 } as const;
/** The /autocompact buttons: auto and three windows. */
export const AUTO_COMPACT_CHOICES: { id: string; value: number | null }[] = [
  { id: 'auto', value: null },
  { id: '400k', value: 400000 },
  { id: '600k', value: 600000 },
  { id: '1m', value: 1000000 },
];
const THOUSAND = 1000;
const MILLION = 1000000;
const HUNDRED_THOUSAND = 100000;

/** A window in tokens, or null for auto; undefined when the value is neither (an integer from 100K to 1M). */
export function validAutoCompactWindow(value: unknown): number | null | undefined {
  if (value === null || value === 'auto') return null;
  return Number.isInteger(value) &&
    (value as number) >= AUTO_COMPACT_MIN &&
    (value as number) <= AUTO_COMPACT_MAX
    ? (value as number)
    : undefined;
}

/** A word as every chat language writes it (an argument is understood in any of them). */
function wordsOf(key: PlainTextKey): string[] {
  return LANGUAGES.map((language) => String(catalogueOf(language)[key]).toLowerCase());
}

/**
 * The owner's words ("auto", "default", "1m", "400k", "500000", "0.5m"; "auto" and the units in any chat language):
 * { value } (null = auto) or { error }.
 */
export function parseAutoCompactWindow(
  text: unknown
): { value: number | null; error?: undefined } | { error: string; value?: undefined } {
  const raw = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]/g, '');
  if (raw === 'default' || wordsOf('settings.autoCompactAuto').includes(raw))
    return { value: null };
  const units: Record<string, number> = {};
  for (const word of wordsOf('settings.unitThousand')) units[word] = THOUSAND;
  for (const word of wordsOf('settings.unitMillion')) units[word] = MILLION;
  const match = /^(\d+(?:[.,]\d+)?)(\D*)$/.exec(raw);
  if (!match || (match[2] && !units[match[2]])) return { error: 'not a window' };
  const unit = units[match[2]] ?? 1;
  const value = Math.round(Number(match[1].replace(',', '.')) * unit);
  return validAutoCompactWindow(value) === undefined ? { error: 'out of range' } : { value };
}

/** 1000000 -> "1M", 400000 -> "400K", 150000 -> "150K". */
export function formatWindow(tokens: unknown): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '?';
  if (tokens >= MILLION && tokens % HUNDRED_THOUSAND === 0) return `${tokens / MILLION}M`;
  return `${Math.round(tokens / THOUSAND)}K`;
}

/**
 * The auto-compact window of a lane for the owner: the value set ("1M", "auto"), the window in force when known
 * (`inForce`, `source`: getContextUsage rawMaxTokens / autocompactSource) and whether the set one waits for the next
 * session. Claude Code uses min(the model's window, the value set).
 */
export function autoCompactState(
  i18n: Translator,
  set: number | null | undefined,
  { inForce = null, source = null }: { inForce?: number | null; source?: string | null } = {}
): { text: string; pending: boolean } {
  const auto = set === null || set === undefined;
  const setText = auto ? i18n.t('settings.autoCompactAuto') : formatWindow(set);
  if (typeof inForce !== 'number') return { text: setText, pending: false };
  let applied: boolean;
  if (auto) applied = source !== 'settings';
  // Without a source (figures of an older image): only an exact match counts
  else if (source === null || source === undefined) applied = inForce === set;
  else applied = source === 'settings' && inForce <= set;
  const inForceText = formatWindow(inForce);
  if (!applied)
    return {
      text: i18n.t('settings.autoCompactPending', { inForce: inForceText, set: setText }),
      pending: true,
    };
  if (auto)
    return {
      text: i18n.t('settings.autoCompactAutoInForce', { inForce: inForceText }),
      pending: false,
    };
  return {
    text:
      inForce < (set as number)
        ? i18n.t('settings.autoCompactSmaller', { set: setText, inForce: inForceText })
        : setText,
    pending: false,
  };
}

/** The auto-compact window in force from a session's getContextUsage, or null. */
export function contextWindow(usage: ContextUsage | null | undefined): ContextWindow | null {
  if (!usage || typeof usage.rawMaxTokens !== 'number') return null;
  return {
    window: usage.rawMaxTokens,
    source: usage.autocompactSource ?? null,
    threshold: typeof usage.autoCompactThreshold === 'number' ? usage.autoCompactThreshold : null,
  };
}

/** The SDK options for a session's auto-compact window: `settings` (flag settings) at start; none for auto. */
export function autoCompactOptions(value: number | null | undefined): {
  settings?: { autoCompactWindow: number };
} {
  return value ? { settings: { autoCompactWindow: value } } : {};
}

/**
 * The worker's window from settings.json (`file`) when it differs from the one it has (`current`): the new value
 * (null = auto), or undefined (nothing set there, invalid, or the same).
 */
export function changedAutoCompact(
  file: SettingsFile | null | undefined,
  current: number | null | undefined
): number | null | undefined {
  const worker = file?.worker;
  if (!worker || !Object.prototype.hasOwnProperty.call(worker, 'autoCompactWindow'))
    return undefined;
  const value = validAutoCompactWindow(worker.autoCompactWindow);
  return value === undefined || value === current ? undefined : value;
}

/**
 * The worker's auto-compact window as its settings section carries it to settings.json: only an explicit choice,
 * never the default. {} or { autoCompactWindow }.
 */
export function explicitAutoCompact(meta: MetaFile | null | undefined): {
  autoCompactWindow?: number | null;
} {
  if (!meta || !Object.prototype.hasOwnProperty.call(meta, 'autoCompactWindow')) return {};
  const valid = validAutoCompactWindow(meta.autoCompactWindow);
  return valid === undefined ? {} : { autoCompactWindow: valid };
}

/** Lanes in callback data and in settings.json. */
export const LANE_SECTIONS: Record<string, 'fastLane' | 'worker' | 'shared'> = {
  f: 'fastLane',
  w: 'worker',
  s: 'shared',
};

/**
 * Models offered by the buttons (aliases Claude Code resolves to the latest of each family), both lanes, with what
 * each is (a phrase: modelChoices gives them in the chat language).
 */
export const MODEL_CHOICES: (ModelChoice & { about: PlainTextKey })[] = [
  { value: 'haiku', displayName: 'Haiku', about: 'settings.modelAboutHaiku' },
  { value: 'sonnet', displayName: 'Sonnet', about: 'settings.modelAboutSonnet' },
  { value: 'opus', displayName: 'Opus', about: 'settings.modelAboutOpus' },
  { value: 'fable', displayName: 'Fable', about: 'settings.modelAboutFable' },
];

/**
 * The versions behind `/model`'s "Previous versions", newest first per family. Claude Code lists only what its aliases
 * stand for now, so they are kept here, the newest ones too: a version leaves the aliases with a later Claude Code. Add a
 * family's new version when it comes out. Each is checked with Claude when it is chosen (the plan may not have it).
 */
export const MODEL_VERSIONS: Record<string, readonly string[]> = {
  opus: [
    'claude-opus-5-6',
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-opus-4-6',
  ],
  sonnet: ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6'],
  haiku: ['claude-haiku-5-5', 'claude-haiku-4-5'],
  fable: ['claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5'],
};

/** Per family, the versions its alias does not stand for now (`resolved`: the aliases' models, as far as known). */
export function previousVersions(resolved: Record<string, string>): string[][] {
  return Object.entries(MODEL_VERSIONS)
    .map(([alias, versions]) => versions.filter((version) => version !== resolved[alias]))
    .filter((versions) => versions.length > 0);
}

/** MODEL_CHOICES with their descriptions in the chat language. */
export function modelChoices(i18n: Translator): ModelChoice[] {
  return MODEL_CHOICES.map(({ value, displayName, about }) => ({
    value,
    displayName,
    description: i18n.t(about),
  }));
}

/** A model name typed by the owner: an alias or a full id, nothing else. */
export function validModel(name: unknown): string | null {
  const value = String(name ?? '').trim();
  return /^[a-z0-9][a-z0-9.\-[\]]{1,63}$/i.test(value) ? value : null;
}

/** A model id without its "claude-" ("opus-5-5"): a family of the buttons and a version. */
const SHORT_MODEL_RE = new RegExp(`^(?:${MODEL_CHOICES.map((c) => c.value).join('|')})-\\d`);

/** The model the owner typed after /model: validModel in lower case (as every id is), a short id made a full one. */
export function typedModel(text: string): string | null {
  const name = validModel(text.toLowerCase());
  return name && SHORT_MODEL_RE.test(name) ? `claude-${name}` : name;
}

/** The words that name a lane before a setting's value, as every chat language writes them. */
const LANE_WORDS: Record<LaneCode, PlainTextKey> = {
  f: 'settings.laneWordsFastLane',
  w: 'settings.laneWordsWorker',
};

/** "worker claude-opus-5-5" → the lane named first (null: none named) and the rest. */
export function splitLane(argument: string): { lane: LaneCode | null; rest: string } {
  const [first = '', ...rest] = argument.trim().split(/\s+/);
  const lane = (Object.keys(LANE_WORDS) as LaneCode[]).find((code) =>
    wordsOf(LANE_WORDS[code]).some((words) => words.split(' ').includes(first.toLowerCase()))
  );
  return lane ? { lane, rest: rest.join(' ') } : { lane: null, rest: argument.trim() };
}

function pick<T>(section: Record<string, unknown> | undefined | null, key: string, fallback: T): T {
  return section && Object.prototype.hasOwnProperty.call(section, key)
    ? (section[key] as T)
    : fallback;
}

/**
 * Every setting with its fallback: settings.json first, then the worker's old meta.json, then the defaults. Effort
 * `null` is the model's own default.
 */
export function resolveSettings(
  settings: SettingsFile | null | undefined,
  meta: MetaFile | null | undefined,
  { workerModel = WORKER_DEFAULT_MODEL }: { workerModel?: string } = {}
): ResolvedSettings {
  const fast = settings?.fastLane;
  const worker = settings?.worker;
  const shared = settings?.shared;
  const mode = pick<string | undefined>(worker, 'mode', meta?.mode);
  const timeZone = pick<string | undefined>(shared, 'timeZone', meta?.timeZone);
  // Missing: the lane's default; null: auto (set by the owner); anything invalid: the default
  const window = (value: unknown, fallback: number | null) => {
    const valid = validAutoCompactWindow(value);
    return valid === undefined ? fallback : valid;
  };
  return {
    fastLane: {
      model: pick<string | null>(fast, 'model', null) ?? FAST_LANE_DEFAULTS.model,
      effort: pick<string | null>(fast, 'effort', FAST_LANE_DEFAULTS.effort),
      autoCompactWindow: window(
        pick<unknown>(fast, 'autoCompactWindow', AUTO_COMPACT_DEFAULTS.fastLane),
        AUTO_COMPACT_DEFAULTS.fastLane
      ),
    },
    worker: {
      model: pick<string | undefined>(worker, 'model', meta?.model) ?? workerModel,
      effort: pick<string | null | undefined>(worker, 'effort', meta?.effort ?? null) ?? null,
      mode: mode && MODES[mode] ? mode : DEFAULT_MODE,
      // Only settings.json: a window not set there is the code's default (never written)
      autoCompactWindow: window(
        pick<unknown>(worker, 'autoCompactWindow', AUTO_COMPACT_DEFAULTS.worker),
        AUTO_COMPACT_DEFAULTS.worker
      ),
    },
    shared: {
      timeZone: isTimeZone(timeZone) ? (timeZone as string) : DEFAULT_TIME_ZONE,
      language:
        validLanguage(pick<unknown>(shared, 'language', meta?.language)) ?? DEFAULT_LANGUAGE,
      voiceMode: pick<string | undefined>(shared, 'voiceMode', meta?.voiceMode),
      voiceName: pick<string | undefined>(shared, 'voiceName', meta?.voiceName),
      voiceModel: pick<string | undefined>(shared, 'voiceModel', meta?.voiceModel),
    },
  };
}

/** An updateJson change: `patch` merged into one lane's section (`f`, `w` or `s`). */
export function settingsUpdate(
  lane: string,
  patch: Record<string, unknown>
): (current: SettingsFile) => SettingsFile {
  const section = LANE_SECTIONS[lane];
  return (current) => ({ ...current, [section]: { ...(current?.[section] ?? {}), ...patch } });
}

const VOICE_NAME_RE = /^[A-Z][a-z]{1,30}$/;

/**
 * A control message's settings, validated (it comes through a queue): only known keys with valid values; null when
 * nothing is left. Effort `default` / null: the model's own.
 */
export function validControl(control: unknown): ControlPatch | null {
  if (!control || typeof control !== 'object') return null;
  const input = control as Record<string, unknown>;
  const out: ControlPatch = {};
  const model = validModel(input.model);
  if (model) out.model = model;
  if (input.effort === null || input.effort === 'default') out.effort = null;
  else if (EFFORT_LEVELS.includes(String(input.effort))) out.effort = String(input.effort);
  if (typeof input.mode === 'string' && MODES[input.mode]) out.mode = input.mode;
  if (isTimeZone(input.timeZone)) out.timeZone = String(input.timeZone);
  const language = input.language === undefined ? null : validLanguage(input.language);
  if (language) out.language = language;
  if (VOICE_MODES.includes(String(input.voiceMode))) out.voiceMode = String(input.voiceMode);
  if (VOICE_NAME_RE.test(String(input.voiceName ?? ''))) out.voiceName = String(input.voiceName);
  const voiceModel = voiceModelKey(input.voiceModel);
  if (voiceModel) out.voiceModel = voiceModel;
  const stopTask = validBackgroundTaskId(input.stopTask);
  if (stopTask && input.stopTask !== undefined) out.stopTask = stopTask;
  return Object.keys(out).length ? out : null;
}

/**
 * A control message as the worker applies it: the settings of its live session (model, effort, mode: one SDK call
 * each) and the shared ones (time zone, voice). Null when the message carries nothing valid.
 */
export function splitControl(raw: unknown): {
  session: ControlPatch;
  shared: ControlPatch;
  stopTask: string | null;
} | null {
  const control = validControl(raw);
  if (!control) return null;
  const session: Record<string, unknown> = {};
  const shared: Record<string, unknown> = {};
  let stopTask: string | null = null;
  for (const [key, value] of Object.entries(control)) {
    if (key === 'stopTask') stopTask = value as string;
    else if (['model', 'effort', 'mode'].includes(key)) session[key] = value;
    else shared[key] = value;
  }
  return { session: session as ControlPatch, shared: shared as ControlPatch, stopTask };
}

/**
 * The command a control message stands for ("/model opus"): its text in the queue, so it still works where the
 * `control` field is dropped, and what the chat log shows.
 */
export function controlText(control: ControlPatch | null | undefined): string {
  const [key, value] = Object.entries(control ?? {})[0] ?? [];
  // Stopping a background task has no text form: the /background list shows what runs
  if (key === 'stopTask') return '/background';
  const commands: Record<string, string> = {
    model: '/model',
    effort: '/effort',
    autoCompactWindow: '/autocompact',
    mode: '/mode',
    timeZone: '/timezone',
    language: '/language',
    voiceMode: '/voice',
    voiceName: '/voice',
  };
  const command = commands[key];
  // The speech model has no text form: the /voice menu shows it
  if (!command) return '/voice';
  if (key === 'autoCompactWindow')
    return `${command} ${value === null || value === undefined ? 'auto' : formatWindow(value).toLowerCase()}`;
  return `${command} ${String(value ?? 'default')}`;
}

/** The names of the settings in describeControl (phrases). */
const SETTING_NAMES: Record<string, PlainTextKey> = {
  model: 'settings.nameModel',
  effort: 'settings.nameEffort',
  mode: 'settings.nameMode',
  timeZone: 'settings.nameTimeZone',
  language: 'settings.nameLanguage',
  voiceMode: 'settings.nameVoiceMode',
  voiceName: 'settings.nameVoiceName',
  voiceModel: 'settings.nameVoiceModel',
  autoCompactWindow: 'settings.nameAutoCompact',
};

/** One line in the chat language for a changed setting ("model opus"). */
export function describeControl(
  i18n: Translator,
  control: Record<string, unknown> | null | undefined
): string {
  const shown = (key: string, value: unknown) => {
    if (key === 'autoCompactWindow')
      return value === null || value === undefined
        ? i18n.t('settings.autoCompactAutoDefault')
        : formatWindow(value);
    const language = key === 'language' ? validLanguage(value) : null;
    if (language) return languageName(language);
    return value === null || value === undefined ? i18n.t('settings.modelDefault') : String(value);
  };
  return Object.entries(control ?? {})
    .map(([key, value]) => {
      const name = SETTING_NAMES[key];
      return `${name ? i18n.t(name) : key} ${shown(key, value)}`;
    })
    .join(', ');
}

/** The keys of `sections` whose values differ from `previous` ({ worker: {…}, shared: {…} }, only those). */
export function changedSettings(
  sections: Record<string, Record<string, unknown> | undefined>,
  previous: Record<string, Record<string, unknown> | undefined> | null | undefined
): Record<string, Record<string, unknown>> {
  const patch: Record<string, Record<string, unknown>> = {};
  for (const section of ['worker', 'shared']) {
    for (const [key, value] of Object.entries(sections[section] ?? {})) {
      if (JSON.stringify(previous?.[section]?.[key]) !== JSON.stringify(value)) {
        patch[section] = { ...(patch[section] ?? {}), [key]: value };
      }
    }
  }
  return patch;
}
