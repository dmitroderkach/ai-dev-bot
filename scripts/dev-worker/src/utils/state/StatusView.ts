/**
 * The figures behind the pinned status, shared by both lanes (`state/status.json`, conditional writes): the pinned
 * message's id, a section per lane (`worker`, `fastLane`: what each knows of itself) and `shared` (Claude's plan
 * windows, voice, time zone, scheduled tasks; whoever saw them last). Each lane writes its own section and the shared
 * figures it has, then renders the whole message from the record, so the other lane's last known figures stay.
 */
import { languageFlag } from '../../i18n/languages';
import type { Translator } from '../../i18n/Translator';
import type { ProgressRecord } from '../../types/progress';
import { runningModelId, shortModelName, type RunningModel } from '../claude/ModelNames';
import { percentText, shareText } from '../Percent';
import { workerLiveness } from './ProgressRecord';
import { autoCompactState } from '../Settings';

export const STATUS_KEY = 'state/status.json';

/** One of Claude's plan windows: how much is used (0-1) and when it resets (unix seconds). */
export interface PlanWindow {
  utilization: number;
  resetsAt: number | null;
}

/** One lane's section of the status record. */
export interface LaneFigures {
  state?: string;
  since?: string;
  task?: string | null;
  /** The model set: an alias (`opus`) or a full id. */
  model?: string;
  /** The one the lane's session really runs on (mergeStatus keeps the last one known). */
  runningModel?: RunningModel;
  effort?: string | null;
  mode?: string;
  ctx?: number | null;
  autoCompactWindow?: number | null;
  ctxWindow?: number | null;
  ctxWindowSource?: string | null;
  ctxThreshold?: number | null;
  lastAnswerAt?: string | null;
  handoverAt?: string;
  /** Candidate mode (modules/stack/candidate.tf): the worker's candidate image tag, or true for the candidate fast lane. */
  candidate?: string | boolean;
  /** The worker on Hetzner, asleep: its server stays until then (ISO; ProgressRecord.serverUntil). */
  serverUntil?: string;
  /** The worker's section: the version of the image it runs (IMAGE_VERSION_ENV), written by the worker itself. */
  version?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

/** The figures both lanes share. */
export interface SharedFigures {
  windows?: Record<string, PlanWindow>;
  speech?: string;
  voice?: { mode?: string; model?: string; name?: string };
  timeZone?: string;
  scheduled?: number;
  series?: number;
  /** The platform version (PLATFORM_VERSION_ENV): written by the fast lane, whose environment follows every apply. */
  platform?: string;
  /** The version the worker's next start runs: the fast lane's own image (IMAGE_VERSION_ENV), written by it. */
  nextWorkerVersion?: string;
}

/** state/status.json. */
export interface StatusRecord {
  statusMessageId?: number | null;
  worker?: LaneFigures;
  fastLane?: LaneFigures;
  shared?: SharedFigures;
}

/** A rate_limit_event's info as the SDK gives it. */
export interface RateLimitInfo {
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number | null }>;
  rateLimitType?: string;
  utilization?: number;
  resetsAt?: number | null;
}

/** Plan windows of a `rate_limit_event` (`unifiedWindows`, or one window from older CLIs). */
export function rateWindows(info: RateLimitInfo = {}): Record<string, PlanWindow> {
  const windows = info.unifiedWindows ?? (info.rateLimitType ? { [info.rateLimitType]: info } : {});
  const out: Record<string, PlanWindow> = {};
  for (const [name, window] of Object.entries(windows)) {
    if (typeof window?.utilization === 'number')
      out[name] = { utilization: window.utilization, resetsAt: window.resetsAt ?? null };
  }
  return out;
}

/** The windows still running: once a window's reset has passed, its figure says nothing about the new one. */
export function currentWindows(
  windows: Record<string, PlanWindow>,
  now = Date.now()
): Record<string, PlanWindow> {
  return Object.fromEntries(
    Object.entries(windows).filter(
      ([, { resetsAt }]) => typeof resetsAt !== 'number' || resetsAt * 1000 > now
    )
  );
}

/**
 * The record with one lane's section replaced (`lane`: `worker` | `fastLane`) and the shared figures given merged in
 * (undefined ones keep the last known value; plan windows merge per window). A section without `runningModel` (no
 * session to ask) keeps the last one known.
 */
export function mergeStatus(
  current: StatusRecord | null | undefined,
  {
    lane,
    figures,
    shared = {},
    now = new Date(),
  }: { lane?: 'worker' | 'fastLane'; figures?: LaneFigures; shared?: SharedFigures; now?: Date }
): StatusRecord {
  const record: StatusRecord = { ...(current ?? {}) };
  if (lane) {
    const runningModel = figures?.runningModel ?? current?.[lane]?.runningModel;
    record[lane] = {
      ...figures,
      ...(runningModel ? { runningModel } : {}),
      updatedAt: now.toISOString(),
    };
  }
  const merged: Record<string, unknown> = { ...(record.shared ?? {}) };
  for (const [name, value] of Object.entries(shared)) {
    if (value === undefined) continue;
    merged[name] =
      name === 'windows'
        ? { ...((merged.windows as Record<string, PlanWindow>) ?? {}), ...value }
        : value;
  }
  record.shared = merged as SharedFigures;
  return record;
}

/** After the fast lane handed a task to a sleeping worker, it shows it as starting this long without a record. */
const HANDOVER_STARTING_MS = 3 * 60 * 1000;

/** Characters of the worker's task shown in the pinned status. */
export const TASK_LABEL_CHARS = 40;

/**
 * What the busy worker is doing, for the pinned status: the first line of its turn's purpose without the bracketed
 * notes the chat layer puts in front, clipped. Null when there is nothing.
 */
export function taskLabel(purpose: unknown, max: number = TASK_LABEL_CHARS): string | null {
  let text = String(purpose ?? '');
  // Drop leading bracketed notes (they can span lines); what follows is the owner's (or the task's) own words
  for (;;) {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith('[')) break;
    const end = trimmed.indexOf(']');
    if (end < 0) break;
    text = trimmed.slice(end + 1);
  }
  const task = /^\s*Task:\s*(.+)$/m.exec(text)?.[1];
  const line = (task ?? text.trim().split('\n')[0] ?? '').trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The worker's section as another lane shows it (the fast lane): the state from the worker's progress record, not
 * from its last status section; while the worker does not run, mode / model / effort are the stored ones.
 */
export function workerView(
  section: LaneFigures | null | undefined,
  {
    progress,
    stored,
    now = Date.now(),
    handoverAt = null,
  }: {
    progress?: ProgressRecord | null;
    stored?: Record<string, unknown>;
    now?: number;
    handoverAt?: string | null;
  } = {}
): LaneFigures {
  const live = section ?? {};
  const updated = Date.parse(progress?.updatedAt ?? '');
  let since = Number.isNaN(updated) ? live.since : progress?.updatedAt;
  // One rule for every reader (workerLiveness): a record nobody refreshed is a worker that does not run
  const liveness = workerLiveness(progress, now);
  let state: string | undefined;
  if (liveness === 'stale') state = 'stopped';
  else if (liveness === 'unknown') state = live.state;
  else state = liveness;
  // This lane just handed a task over to a sleeping worker: it is being started though no record says so yet
  const handedOver = Date.parse(handoverAt ?? '');
  if (
    state === 'stopped' &&
    !Number.isNaN(handedOver) &&
    now - handedOver < HANDOVER_STARTING_MS &&
    (Number.isNaN(updated) || updated < handedOver)
  ) {
    state = 'starting';
    since = handoverAt ?? undefined;
  }
  if (state === 'running' || state === 'busy')
    return {
      ...stored,
      ...live,
      state,
      task: state === 'busy' ? (taskLabel(progress?.purpose) ?? live.task ?? null) : null,
    };
  // Asleep on a server kept to its billed hour (Hetzner): until when, while that is still ahead
  const serverUntil = progress?.serverUntil;
  const held =
    state === 'stopped' && serverUntil && Date.parse(serverUntil) > now ? { serverUntil } : {};
  return { ...live, ...stored, state, since, ctx: live.ctx, ...held };
}

/** The worker states in which the worker process itself runs (and writes its own section). */
const LIVE_WORKER_STATES = ['busy', 'running', 'starting'];

/** The image a process was built from (DEV_WORKER_VERSION, baked in by scripts/build-dev-worker-image.sh), if known. */
export const IMAGE_VERSION_ENV = 'DEV_WORKER_VERSION';

/**
 * The template version the stack was applied from (PLATFORM_VERSION of the fast lane's function, fast_lane.tf: the
 * module source's `?ref=`; none for a module from a local path, the template's own stack).
 */
export const PLATFORM_VERSION_ENV = 'PLATFORM_VERSION';

/**
 * The bottom line of the status (null when no version is known). The platform version, the applied stack: written by
 * the fast lane (shared; an apply updates the Lambda's environment at once, while a running worker task keeps the one
 * it was started with). The worker's: while it runs (busy, running, starting), the version of the image it runs, as it
 * wrote it in its section, and `→ next start <version>` when the image the next start runs differs; while it does not
 * run, only the version its next start runs. The next start's version is the fast lane's own image (shared, written by
 * the fast lane: the same build as the worker image published last; the apply after a publish moves the fast lane to
 * it); unknown, the worker's recorded one stands in.
 */
export function versionsLine(
  i18n: Translator,
  record: StatusRecord | null | undefined
): string | null {
  const worker = record?.worker ?? {};
  const platform = record?.shared?.platform;
  const next = record?.shared?.nextWorkerVersion;
  const parts: string[] = [];
  if (platform) parts.push(i18n.t('status.versionPlatform', { version: platform }));
  if (LIVE_WORKER_STATES.includes(String(worker.state)) && (worker.version || next)) {
    // A running worker of an image without a version (from before the images carried one): unknown, as other figures
    const running = worker.version ?? '?';
    parts.push(
      i18n.t('status.versionWorker', { version: running }) +
        (next && next !== running ? i18n.t('status.versionNext', { version: next }) : '')
    );
  } else {
    const version = next ?? worker.version;
    if (version) parts.push(i18n.t('status.versionWorker', { version }));
  }
  if (!parts.length) return null;
  // The first part is capitalized ("Platform …", or "Worker …" without a platform version)
  const line = parts.join(' · ');
  return `🧩 ${line.charAt(0).toLocaleUpperCase(i18n.locale)}${line.slice(1)}`;
}

/** How the status text is rendered. */
export interface StatusRenderOptions {
  timeZone?: string;
  modes?: Record<string, { emoji: string }>;
  voiceModels?: Record<string, { label: string }>;
  autoCompactSet?: { worker: number | null; fastLane: number | null } | null;
}

/**
 * The pinned status text of both lanes. Telegram's pinned bar shows only the start of the first line (~60 characters
 * on a phone), so the first line is a dense summary (the chat language's flag, worker state, mode and model, the fast
 * lane's model, Claude's windows, speech spend); the lanes and the shared lines follow, the versions last.
 */
export function renderStatus(
  i18n: Translator,
  record: StatusRecord | null | undefined,
  {
    timeZone = 'Europe/Warsaw',
    modes = {},
    voiceModels = {},
    autoCompactSet = null,
  }: StatusRenderOptions = {}
): string {
  const time = (iso: string | undefined | null, withDay = false) =>
    iso
      ? new Date(iso).toLocaleString(i18n.locale, {
          timeZone,
          ...(withDay ? { weekday: 'short' } : {}),
          hour: '2-digit',
          minute: '2-digit',
        })
      : '?';
  const worker = record?.worker ?? {};
  const fast = record?.fastLane ?? {};
  const shared = record?.shared ?? {};
  const windows = currentWindows(shared.windows ?? {});
  const reset = (name: string, withDay: boolean) => {
    const resetsAt = windows[name]?.resetsAt;
    return resetsAt ? time(new Date(resetsAt * 1000).toISOString(), withDay) : '?';
  };
  const emojis: Record<string, string> = {
    busy: '🔵',
    running: '🟢',
    starting: '⏳',
    stopping: '😴',
    stopped: '💤',
  };
  const stateEmoji = emojis[String(worker.state)] ?? '❔';
  const mode = modes[String(worker.mode)];
  const ctx = (value: unknown) => (typeof value === 'number' ? ` · ctx ${percentText(value)}` : '');
  // Candidate mode: a worker running the candidate image (its tag), the candidate fast lane answering. Only a live
  // worker counts: a stopped one keeps its last section until the next worker writes its own
  const workerCandidate =
    worker.candidate && LIVE_WORKER_STATES.includes(String(worker.state))
      ? String(worker.candidate)
      : null;
  const candidate = workerCandidate || fast.candidate ? '🧪' : '';
  // What an alias stands for depends on the image's Claude Code: a sleeping worker's next start runs the next image
  const workerLive = LIVE_WORKER_STATES.includes(String(worker.state));
  const workerModel = runningModelId(
    worker.runningModel,
    worker.model,
    workerLive ? worker.version : (shared.nextWorkerVersion ?? worker.version)
  );
  const fastModel = runningModelId(fast.runningModel, fast.model, shared.nextWorkerVersion);
  const modelText = (set: string | undefined, id: string | null) =>
    set && id && id !== set ? `${set} (${id})` : (set ?? '?');
  const summary =
    // The chat language first: it follows /language at once (the status is redrawn on a change)
    languageFlag(i18n.current) +
    candidate +
    // The pinned bar shows only this line: both lanes' context is here, not only in the lines below
    `${stateEmoji}${mode?.emoji ?? ''} ${shortModelName(workerModel ?? worker.model ?? '?')}${ctx(worker.ctx)} · ⚡${shortModelName(fastModel ?? fast.model ?? '?')}` +
    `${typeof fast.ctx === 'number' ? ` ctx ${percentText(fast.ctx)}` : ''} · ` +
    i18n.t('status.summaryLimits', {
      five: shareText(windows.five_hour?.utilization),
      week: shareText(windows.seven_day?.utilization),
    }) +
    `${shared.speech ? ` · 🔊${shared.speech}` : ''}`;
  const since = time(worker.since ?? worker.updatedAt);
  const states: Record<string, string> = {
    busy: worker.task ? i18n.t('status.busyTask', { task: worker.task }) : i18n.t('status.busy'),
    running: i18n.t('status.running'),
    starting: i18n.t('status.starting', { time: since }),
    stopping: i18n.t('status.stopping'),
    stopped: worker.serverUntil
      ? i18n.t('status.stoppedServer', { time: since, until: time(worker.serverUntil) })
      : i18n.t('status.stopped', { time: since }),
  };
  const workerState = states[String(worker.state)] ?? i18n.t('status.unknown');
  const voice = shared.voice;
  // The window set per lane and the one in force; "(from the next session: …)" while the set one waits for a new one
  const setOf = (lane: LaneFigures, name: 'worker' | 'fastLane') =>
    autoCompactSet && name in autoCompactSet ? autoCompactSet[name] : lane.autoCompactWindow;
  const autoCompact = (lane: LaneFigures, name: 'worker' | 'fastLane') =>
    autoCompactState(i18n, setOf(lane, name), {
      inForce: lane.ctxWindow,
      source: lane.ctxWindowSource,
    }).text;
  const versions = versionsLine(i18n, record);
  const showAutoCompact =
    Boolean(autoCompactSet) ||
    'autoCompactWindow' in worker ||
    'autoCompactWindow' in fast ||
    typeof worker.ctxWindow === 'number' ||
    typeof fast.ctxWindow === 'number';
  return [
    summary,
    '',
    i18n.t('status.workerLine', {
      state: workerState,
      mode: worker.mode ?? '?',
      model: modelText(worker.model, workerModel),
      effort: worker.effort ?? 'default',
    }) +
      ctx(worker.ctx) +
      (workerCandidate ? ` · 🧪 ${workerCandidate}` : ''),
    i18n.t('status.fastLaneLine', {
      model: modelText(fast.model, fastModel),
      effort: fast.effort ?? 'default',
    }) +
      ctx(fast.ctx) +
      (fast.lastAnswerAt ? i18n.t('status.answerAt', { time: time(fast.lastAnswerAt) }) : '') +
      (fast.candidate ? i18n.t('status.candidate') : ''),
    ...(showAutoCompact
      ? [
          i18n.t('status.autoCompactLine', {
            worker: autoCompact(worker, 'worker'),
            fastLane: autoCompact(fast, 'fastLane'),
          }),
        ]
      : []),
    i18n.t('status.limitsLine', {
      five: reset('five_hour', false),
      week: reset('seven_day', true),
    }),
    ...(voice
      ? [
          `🔊 ${voice.mode ?? 'auto'} · ${voiceModels[String(voice.model)]?.label ?? voice.model ?? '?'} · ${voice.name ?? '?'}`,
        ]
      : []),
    // ⏰ one-off scheduled tasks, 🔁 recurring series (active and paused)
    `🕐 ${shared.timeZone ?? timeZone}${shared.scheduled ? ` · ⏰ ${shared.scheduled}` : ''}${shared.series ? ` · 🔁 ${shared.series}` : ''}`,
    ...(versions ? [versions] : []),
  ].join('\n');
}
