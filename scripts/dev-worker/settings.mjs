/**
 * The chat's settings, shared by both lanes (plan "Fast lane for the dev chat": "Separate settings per lane",
 * "Commands: who handles what"): `state/settings.json`, written with conditional writes (ETag) by whichever lane the
 * owner changed it in, so neither overwrites the other.
 *
 *   { fastLane: { model, effort, autoCompactWindow },        the fast lane's own (it reads them at each invocation)
 *     worker:   { model, effort, mode, autoCompactWindow },  the worker's (read at its start; a running worker gets a
 *                                                            control message, the auto-compact window before its turn)
 *     shared:   { timeZone, voiceMode, voiceName, voiceModel } }   both lanes
 *
 * Before this file existed the worker kept its settings in `state/meta.json`: a value missing here falls back to it
 * (resolveSettings), and the worker writes its values here on its first save, so the fallback is used once.
 *
 * Control messages: a setting the fast lane changes while the worker runs reaches it as `{ control: { … } }` in its
 * queue (validControl), which the worker applies to the live session without a model turn. `stopTask` (a background
 * task id) is no setting: the fast lane's /background button stops that task of the running worker.
 */
import { isTimeZone, validBackgroundTaskId } from './session-state.mjs';
import { DEFAULT_MODE, EFFORT_LEVELS, MODES, VOICE_MODELS } from './telegram-format.mjs';

export const SETTINGS_KEY = 'state/settings.json';
export const DEFAULT_TIME_ZONE = 'Europe/Warsaw';
export const FAST_LANE_DEFAULTS = { model: 'sonnet', effort: 'low' };
/** The worker's model when nothing is set (the task's CLAUDE_MODEL default). */
export const WORKER_DEFAULT_MODEL = 'opus';
export const VOICE_MODES = ['auto', 'on', 'off'];

/**
 * Claude Code's auto-compact window (`autoCompactWindow`, tokens) per lane (plan "/autocompact command and the
 * auto-compact window in the status"): null = Claude Code's own default ("auto"; about 400K on 1M-window models from
 * Claude Code 2.1.334, about 967K before). The owner's decision (2026-12-04): the worker 1M (as before 2.1.334), the
 * fast lane auto (its sessions change all the time and its transcript is capped). Given at session start
 * (`options.settings`); on SDK 0.3.332 a live `applyFlagSettings` changes nothing, so a change applies from the lane's
 * next session.
 */
export const AUTO_COMPACT_MIN = 100000;
export const AUTO_COMPACT_MAX = 1000000;
export const AUTO_COMPACT_DEFAULTS = { fastLane: null, worker: 1000000 };
/** The /autocompact buttons: auto and three windows. */
export const AUTO_COMPACT_CHOICES = [
  { id: 'auto', value: null },
  { id: '400k', value: 400000 },
  { id: '600k', value: 600000 },
  { id: '1m', value: 1000000 },
];

/** A window in tokens, or null for auto; undefined when the value is neither (an integer from 100K to 1M). */
export function validAutoCompactWindow(value) {
  if (value === null || value === 'auto') return null;
  return Number.isInteger(value) && value >= AUTO_COMPACT_MIN && value <= AUTO_COMPACT_MAX
    ? value
    : undefined;
}

/** The owner's words ("auto", "default", "1m", "400k", "500000", "0.5m"): { value } (null = auto) or { error }. */
export function parseAutoCompactWindow(text) {
  const raw = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]/g, '');
  if (raw === 'auto' || raw === 'default' || raw === 'авто') return { value: null };
  const match = /^(\d+(?:[.,]\d+)?)(k|m|к|м)?$/.exec(raw);
  if (!match) return { error: 'not a window' };
  const unit = { k: 1000, к: 1000, m: 1000000, м: 1000000 }[match[2]] ?? 1;
  const value = Math.round(Number(match[1].replace(',', '.')) * unit);
  return validAutoCompactWindow(value) === undefined ? { error: 'out of range' } : { value };
}

/** 1000000 -> "1M", 400000 -> "400K", 150000 -> "150K". */
export function formatWindow(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '?';
  if (tokens >= 1000000 && tokens % 100000 === 0) return `${tokens / 1000000}M`;
  return `${Math.round(tokens / 1000)}K`;
}

/**
 * The auto-compact window of a lane for the owner: the value set ("1M", "авто"), the window in force when known
 * (`inForce`, `source`: getContextUsage rawMaxTokens / autocompactSource) and whether the set one waits for the next
 * session ({ text, pending }). Claude Code uses min(the model's window, the value set): a set value is in force when
 * the session took it from settings (source "settings") and the window is no larger, also on a model with a smaller
 * window (haiku's 200K under 400K set; "400K (діє 200K)"). Auto is in force when the window is not from settings.
 * "авто (400K)": auto and what Claude Code chose; "1M (з наступної сесії: 400K)": the session still runs with 1M.
 */
export function autoCompactState(set, { inForce = null, source = null } = {}) {
  const auto = set === null || set === undefined;
  const setText = auto ? 'авто' : formatWindow(set);
  if (typeof inForce !== 'number') return { text: setText, pending: false };
  let applied;
  if (auto) applied = source !== 'settings';
  // Without a source (figures of an older image): only an exact match counts
  else if (source === null || source === undefined) applied = inForce === set;
  else applied = source === 'settings' && inForce <= set;
  if (!applied)
    return { text: `${formatWindow(inForce)} (з наступної сесії: ${setText})`, pending: true };
  if (auto) return { text: `авто (${formatWindow(inForce)})`, pending: false };
  return {
    text: inForce < set ? `${setText} (діє ${formatWindow(inForce)})` : setText,
    pending: false,
  };
}

/**
 * The auto-compact window in force from a session's getContextUsage (SDK: `rawMaxTokens` is the window compaction is
 * measured against, `autocompactSource` where it came from: "settings", "model-default", …), or null.
 */
export function contextWindow(usage) {
  if (!usage || typeof usage.rawMaxTokens !== 'number') return null;
  return {
    window: usage.rawMaxTokens,
    source: usage.autocompactSource ?? null,
    threshold: typeof usage.autoCompactThreshold === 'number' ? usage.autoCompactThreshold : null,
  };
}

/** The SDK options for a session's auto-compact window: `settings` (flag settings) at start; none for auto. */
export function autoCompactOptions(value) {
  return value ? { settings: { autoCompactWindow: value } } : {};
}

/**
 * The worker's window from settings.json (`file`) when it differs from the one it has (`current`): the new value
 * (null = auto), or undefined (nothing set there, invalid, or the same). The worker reads it before each turn (the
 * fast lane's /autocompact for the worker is no control message).
 */
export function changedAutoCompact(file, current) {
  const worker = file?.worker;
  if (!worker || !Object.prototype.hasOwnProperty.call(worker, 'autoCompactWindow'))
    return undefined;
  const value = validAutoCompactWindow(worker.autoCompactWindow);
  return value === undefined || value === current ? undefined : value;
}

/**
 * The worker's auto-compact window as its settings section carries it to settings.json: only an explicit choice
 * (the key in meta.json, from settings.json or its own /autocompact), never the default, so "not set" stays the code's
 * default and a later default change reaches existing installs. {} or { autoCompactWindow }.
 */
export function explicitAutoCompact(meta) {
  if (!meta || !Object.prototype.hasOwnProperty.call(meta, 'autoCompactWindow')) return {};
  const valid = validAutoCompactWindow(meta.autoCompactWindow);
  return valid === undefined ? {} : { autoCompactWindow: valid };
}

/** Lanes in callback data and in settings.json. */
export const LANE_SECTIONS = { f: 'fastLane', w: 'worker', s: 'shared' };

/** Models offered by the buttons (aliases Claude Code resolves to the latest of each family), both lanes. */
export const MODEL_CHOICES = [
  { value: 'haiku', displayName: 'Haiku', description: 'найшвидша, для коротких відповідей' },
  { value: 'sonnet', displayName: 'Sonnet', description: 'швидка й розумна (дефолт Лямбди)' },
  { value: 'opus', displayName: 'Opus', description: 'найсильніша (дефолт воркера)' },
  { value: 'fable', displayName: 'Fable', description: 'найновіша модель' },
];

/** A model name typed by the owner: an alias or a full id, nothing else. */
export function validModel(name) {
  const value = String(name ?? '').trim();
  return /^[a-z0-9][a-z0-9.\-[\]]{1,63}$/i.test(value) ? value : null;
}

const pick = (section, key, fallback) =>
  section && Object.prototype.hasOwnProperty.call(section, key) ? section[key] : fallback;

/**
 * Every setting with its fallback: settings.json first, then the worker's old meta.json, then the defaults. Effort
 * `null` is the model's own default.
 */
export function resolveSettings(settings, meta, { workerModel = WORKER_DEFAULT_MODEL } = {}) {
  const fast = settings?.fastLane;
  const worker = settings?.worker;
  const shared = settings?.shared;
  const mode = pick(worker, 'mode', meta?.mode);
  const timeZone = pick(shared, 'timeZone', meta?.timeZone);
  // Missing: the lane's default; null: auto (set by the owner); anything invalid: the default
  const window = (value, fallback) => {
    const valid = validAutoCompactWindow(value);
    return valid === undefined ? fallback : valid;
  };
  return {
    fastLane: {
      model: pick(fast, 'model', null) ?? FAST_LANE_DEFAULTS.model,
      effort: pick(fast, 'effort', FAST_LANE_DEFAULTS.effort),
      autoCompactWindow: window(
        pick(fast, 'autoCompactWindow', AUTO_COMPACT_DEFAULTS.fastLane),
        AUTO_COMPACT_DEFAULTS.fastLane
      ),
    },
    worker: {
      model: pick(worker, 'model', meta?.model) ?? workerModel,
      effort: pick(worker, 'effort', meta?.effort ?? null) ?? null,
      mode: MODES[mode] ? mode : DEFAULT_MODE,
      // Only settings.json: a window not set there is the code's default (never written), so a later default
      // change reaches existing installs; only the owner's /autocompact choice is stored
      autoCompactWindow: window(
        pick(worker, 'autoCompactWindow', AUTO_COMPACT_DEFAULTS.worker),
        AUTO_COMPACT_DEFAULTS.worker
      ),
    },
    shared: {
      timeZone: isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE,
      voiceMode: pick(shared, 'voiceMode', meta?.voiceMode),
      voiceName: pick(shared, 'voiceName', meta?.voiceName),
      voiceModel: pick(shared, 'voiceModel', meta?.voiceModel),
    },
  };
}

/** An updateJson change: `patch` merged into one lane's section (`f`, `w` or `s`). */
export function settingsUpdate(lane, patch) {
  const section = LANE_SECTIONS[lane];
  return (current) => ({ ...current, [section]: { ...(current?.[section] ?? {}), ...patch } });
}

/**
 * A control message's settings, validated (it comes through a queue): only known keys with valid values; null when
 * nothing is left. Effort `default` / null: the model's own.
 */
export function validControl(control) {
  if (!control || typeof control !== 'object') return null;
  const out = {};
  if (validModel(control.model)) out.model = validModel(control.model);
  if (control.effort === null || control.effort === 'default') out.effort = null;
  else if (EFFORT_LEVELS.includes(control.effort)) out.effort = control.effort;
  if (MODES[control.mode]) out.mode = control.mode;
  if (isTimeZone(control.timeZone)) out.timeZone = control.timeZone;
  if (VOICE_MODES.includes(control.voiceMode)) out.voiceMode = control.voiceMode;
  if (/^[A-Z][a-z]{1,30}$/.test(String(control.voiceName ?? ''))) out.voiceName = control.voiceName;
  if (VOICE_MODELS[control.voiceModel]) out.voiceModel = control.voiceModel;
  if (validBackgroundTaskId(control.stopTask)) out.stopTask = control.stopTask;
  return Object.keys(out).length ? out : null;
}

/**
 * A control message as the worker applies it (worker.mjs applyControl): the settings of its live session (model,
 * effort, mode: one SDK call each) and the shared ones (time zone, voice: its settings copy and a note for Claude).
 * Null when the message carries nothing valid.
 */
export function splitControl(raw) {
  const control = validControl(raw);
  if (!control) return null;
  const session = {};
  const shared = {};
  let stopTask = null;
  for (const [key, value] of Object.entries(control)) {
    if (key === 'stopTask') stopTask = value;
    else if (['model', 'effort', 'mode'].includes(key)) session[key] = value;
    else shared[key] = value;
  }
  return { session, shared, stopTask };
}

/**
 * The command a control message stands for ("/model opus"): its text in the queue, so it still works where the
 * `control` field is dropped, and what the chat log shows.
 */
export function controlText(control) {
  const [key, value] = Object.entries(control ?? {})[0] ?? [];
  // Stopping a background task has no text form: the /background list shows what runs
  if (key === 'stopTask') return '/background';
  const command = {
    model: '/model',
    effort: '/effort',
    autoCompactWindow: '/autocompact',
    mode: '/mode',
    timeZone: '/timezone',
    voiceMode: '/voice',
    voiceName: '/voice',
  }[key];
  // The speech model has no text form: the /voice menu shows it
  if (!command) return '/voice';
  if (key === 'autoCompactWindow')
    return `${command} ${value === null || value === undefined ? 'auto' : formatWindow(value).toLowerCase()}`;
  return `${command} ${value ?? 'default'}`;
}

/** One line in Ukrainian for a changed setting ("модель opus"). */
export function describeControl(control) {
  const names = {
    model: 'модель',
    effort: 'effort',
    mode: 'режим',
    timeZone: 'таймзона',
    voiceMode: 'голосові відповіді',
    voiceName: 'голос',
    voiceModel: 'модель голосу',
    autoCompactWindow: 'автокомпакт',
  };
  const shown = (key, value) =>
    key === 'autoCompactWindow'
      ? value === null || value === undefined
        ? 'авто (за замовчуванням Claude Code)'
        : formatWindow(value)
      : (value ?? 'за замовчуванням моделі');
  return Object.entries(control ?? {})
    .map(([key, value]) => `${names[key] ?? key} ${shown(key, value)}`)
    .join(', ');
}

/** The keys of `sections` whose values differ from `previous` ({ worker: {…}, shared: {…} }, only those). */
export function changedSettings(sections, previous) {
  const patch = {};
  for (const section of ['worker', 'shared']) {
    for (const [key, value] of Object.entries(sections[section] ?? {})) {
      if (JSON.stringify(previous?.[section]?.[key]) !== JSON.stringify(value)) {
        patch[section] = { ...(patch[section] ?? {}), [key]: value };
      }
    }
  }
  return patch;
}
