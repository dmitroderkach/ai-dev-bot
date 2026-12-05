import { workerLiveness } from './session-state.mjs';
import { autoCompactState } from './settings.mjs';

/**
 * The pinned status of the chat (shared by the worker and the fast lane, docs/DEV_WORKER.md "Pinned status", "Code
 * layout"): a message pinned at the top of the chat with the session's settings and limits, edited in place
 * (silently) when they change; its id is kept by the host (`statusMessageId`). A lost or unpinned one is replaced.
 *
 * createPinnedStatus({ log, telegram, chatId, getMeta, setMeta, persistMeta, body, isStopping, formatTime }):
 * - body({ sleeping }) -> the status text (the host decides what it shows);
 * - getMeta() / setMeta(meta): the host's state holding `statusMessageId`; persistMeta(): save it at once;
 * - isStopping(): no more scheduled updates; formatTime(date): the "updated" time.
 */
export function createPinnedStatus({
  log,
  telegram,
  chatId,
  getMeta,
  setMeta,
  persistMeta,
  body: statusBody,
  isStopping = () => false,
  formatTime,
}) {
  let statusTimer = null;
  let lastStatusBody = null;
  let statusUpdating = Promise.resolve();

  function scheduleStatusUpdate() {
    if (statusTimer || isStopping()) return;
    statusTimer = setTimeout(() => {
      statusTimer = null;
      void updateStatus();
    }, 3000);
    statusTimer.unref?.();
  }

  /**
   * Edit the pinned status (or send and pin a new one). `sleeping`: the host is stopping; `fresh` (`/status`): a new
   * message at the bottom of the chat, pinned instead of the old one.
   */
  function updateStatus({ sleeping = false, fresh = false } = {}) {
    statusUpdating = statusUpdating.then(async () => {
      try {
        const body = await statusBody({ sleeping });
        if (fresh && getMeta()?.statusMessageId) {
          await telegram.call('unpinChatMessage', { message_id: getMeta().statusMessageId });
          setMeta({ ...getMeta(), statusMessageId: null });
        }
        if (body === lastStatusBody && getMeta()?.statusMessageId) return;
        const text = `${body}\n\nоновлено ${formatTime(new Date())}`;
        if (getMeta()?.statusMessageId) {
          const edited = await telegram.request(
            'editMessageText',
            () =>
              JSON.stringify({
                chat_id: chatId,
                message_id: getMeta().statusMessageId,
                text,
              }),
            { 'Content-Type': 'application/json' }
          );
          if (edited.ok || /not modified/i.test(edited.description ?? '')) {
            lastStatusBody = body;
            return;
          }
        }
        const sent = await telegram.call('sendMessage', { text, disable_notification: true });
        if (!sent?.message_id) return;
        await telegram.call('pinChatMessage', {
          message_id: sent.message_id,
          disable_notification: true,
        });
        lastStatusBody = body;
        setMeta({ ...(getMeta() ?? {}), statusMessageId: sent.message_id });
        await persistMeta();
      } catch (error) {
        log('status update failed', error);
      }
    });
    return statusUpdating;
  }

  /** Drop a scheduled update (the host is stopping and updates the status itself). */
  function cancelScheduled() {
    if (statusTimer) clearTimeout(statusTimer);
  }

  return { scheduleStatusUpdate, updateStatus, cancelScheduled };
}

// ---------------------------------------------------------------------------------------------- both lanes

/**
 * The figures behind the pinned status, shared by both lanes (`state/status.json`, conditional writes): the pinned
 * message's id, a section per lane (`worker`, `fastLane`: what each knows of itself) and `shared` (Claude's plan
 * windows, voice, time zone, scheduled tasks; whoever saw them last). Each lane writes its own section and the shared
 * figures it has, then renders the whole message from the record, so the other lane's last known figures stay.
 */
export const STATUS_KEY = 'state/status.json';

/** Plan windows of a `rate_limit_event` (`unifiedWindows`, or one window from older CLIs): name → { utilization 0-1, resetsAt }. */
export function rateWindows(info = {}) {
  const windows = info.unifiedWindows ?? (info.rateLimitType ? { [info.rateLimitType]: info } : {});
  const out = {};
  for (const [name, window] of Object.entries(windows)) {
    if (typeof window?.utilization === 'number')
      out[name] = { utilization: window.utilization, resetsAt: window.resetsAt ?? null };
  }
  return out;
}

/**
 * The record with one lane's section replaced (`lane`: `worker` | `fastLane`) and the shared figures given merged in
 * (undefined ones keep the last known value; plan windows merge per window).
 */
export function mergeStatus(current, { lane, figures, shared = {}, now = new Date() }) {
  const record = { ...(current ?? {}) };
  if (lane) record[lane] = { ...figures, updatedAt: now.toISOString() };
  const merged = { ...(record.shared ?? {}) };
  for (const [name, value] of Object.entries(shared)) {
    if (value === undefined) continue;
    merged[name] = name === 'windows' ? { ...(merged.windows ?? {}), ...value } : value;
  }
  record.shared = merged;
  return record;
}

/** After the fast lane handed a task to a sleeping worker, it shows it as starting this long without a record. */
const HANDOVER_STARTING_MS = 3 * 60 * 1000;

/** Characters of the worker's task shown in the pinned status. */
export const TASK_LABEL_CHARS = 40;

/**
 * What the busy worker is doing, for the pinned status: the first line of its turn's purpose without the bracketed
 * notes the chat layer puts in front ("[Handed over …]", "[Worker note …]"), clipped. Null when there is nothing.
 */
export function taskLabel(purpose, max = TASK_LABEL_CHARS) {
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
 * The worker's section as another lane shows it (the fast lane): the state from the worker's progress record (the
 * worker writes it on every step and as its last step before exiting), not from its last status section, which a
 * stopped or crashed worker no longer updates; while the worker does not run, mode / model / effort are the stored
 * ones (state/settings.json `worker`, resolveSettings), which a change made in the fast lane updates.
 */
export function workerView(
  section,
  { progress, stored, now = Date.now(), handoverAt = null } = {}
) {
  const live = section ?? {};
  const updated = Date.parse(progress?.updatedAt ?? '');
  let since = Number.isNaN(updated) ? live.since : progress.updatedAt;
  // One rule for every reader (session-state.mjs workerLiveness): a record nobody refreshed (a crash, a kill, a
  // failed start) is a worker that does not run, whatever its last state said
  const liveness = workerLiveness(progress, now);
  let state;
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
    since = handoverAt;
  }
  if (state === 'running' || state === 'busy')
    return {
      ...stored,
      ...live,
      state,
      task: state === 'busy' ? (taskLabel(progress?.purpose) ?? live.task ?? null) : null,
    };
  return { ...live, ...stored, state, since, ctx: live.ctx };
}

const pct = (value) => (typeof value === 'number' ? `${Math.round(value * 100)}%` : '?');

/**
 * The pinned status text of both lanes. Telegram's pinned bar shows only the start of the first line (~60 characters
 * on a phone), so the first line is a dense summary (worker state, mode and model, the fast lane's model, Claude's
 * windows, speech spend); the lanes and the shared lines follow. `modes`: telegram-format.mjs MODES.
 * `autoCompactSet`: { worker, fastLane } the auto-compact windows set (state/settings.json resolved: the source of
 * truth, as a lane's own figures can lag a change the other lane made); the windows in force come from each lane's
 * own figures (its last getContextUsage).
 */
export function renderStatus(
  record,
  { timeZone = 'Europe/Warsaw', modes = {}, voiceModels = {}, autoCompactSet = null } = {}
) {
  const time = (iso, withDay = false) =>
    iso
      ? new Date(iso).toLocaleString('uk-UA', {
          timeZone,
          ...(withDay ? { weekday: 'short' } : {}),
          hour: '2-digit',
          minute: '2-digit',
        })
      : '?';
  const worker = record?.worker ?? {};
  const fast = record?.fastLane ?? {};
  const shared = record?.shared ?? {};
  const windows = shared.windows ?? {};
  const reset = (name, withDay) =>
    windows[name]?.resetsAt
      ? time(new Date(windows[name].resetsAt * 1000).toISOString(), withDay)
      : '?';
  const stateEmoji =
    { busy: '🔵', running: '🟢', starting: '⏳', stopping: '😴', stopped: '💤' }[worker.state] ??
    '❔';
  const mode = modes[worker.mode];
  const ctx = (value) => (typeof value === 'number' ? ` · ctx ${Math.round(value)}%` : '');
  // Candidate mode: a worker running the candidate image (its tag), the candidate fast lane answering. Only a live
  // worker counts: a stopped one keeps its last section until the next worker writes its own
  const workerCandidate =
    worker.candidate && ['busy', 'running', 'starting'].includes(worker.state)
      ? worker.candidate
      : null;
  const candidate = workerCandidate || fast.candidate ? '🧪' : '';
  const summary =
    candidate +
    // The pinned bar shows only this line: both lanes' context is here, not only in the lines below
    // (the auto-compact windows are on their own line below: this one stays as short as before)
    `${stateEmoji}${mode?.emoji ?? ''} ${worker.model ?? '?'}${ctx(worker.ctx)} · ⚡${fast.model ?? '?'}` +
    `${typeof fast.ctx === 'number' ? ` ctx ${Math.round(fast.ctx)}%` : ''} · ` +
    `5г ${pct(windows.five_hour?.utilization)} · тж ${pct(windows.seven_day?.utilization)}` +
    `${shared.speech ? ` · 🔊${shared.speech}` : ''}`;
  const workerState =
    {
      busy: worker.task ? `🔵 працює над «${worker.task}»` : '🔵 працює над задачею',
      running: '🟢 запущений, вільний',
      starting: `⏳ піднімається з ${time(worker.since ?? worker.updatedAt)}`,
      stopping: '😴 засинає, зберігає контекст',
      stopped: `💤 спить з ${time(worker.since ?? worker.updatedAt)}`,
    }[worker.state] ?? '❔ стан невідомий';
  const voice = shared.voice;
  // The window set per lane and the one in force; "(з наступної сесії: …)" while the set one waits for a new session
  const setOf = (lane, name) =>
    autoCompactSet && name in autoCompactSet ? autoCompactSet[name] : lane.autoCompactWindow;
  const autoCompact = (lane, name) =>
    autoCompactState(setOf(lane, name), {
      inForce: lane.ctxWindow,
      source: lane.ctxWindowSource,
    }).text;
  const showAutoCompact =
    Boolean(autoCompactSet) ||
    'autoCompactWindow' in worker ||
    'autoCompactWindow' in fast ||
    typeof worker.ctxWindow === 'number' ||
    typeof fast.ctxWindow === 'number';
  return [
    summary,
    '',
    `🛠 Воркер: ${workerState} · режим ${worker.mode ?? '?'} · ${worker.model ?? '?'} · effort ${worker.effort ?? 'default'}${ctx(worker.ctx)}${workerCandidate ? ` · 🧪 ${workerCandidate}` : ''}`,
    `⚡ Лямбда: ${fast.model ?? '?'} · effort ${fast.effort ?? 'default'}${ctx(fast.ctx)}${fast.lastAnswerAt ? ` · відповідь ${time(fast.lastAnswerAt)}` : ''}${fast.candidate ? ' · 🧪 кандидат' : ''}`,
    ...(showAutoCompact
      ? [
          `🗜 Автокомпакт: воркер ${autoCompact(worker, 'worker')} · лямбда ${autoCompact(fast, 'fastLane')}`,
        ]
      : []),
    `📊 5 год ↻${reset('five_hour', false)} · тиждень ↻${reset('seven_day', true)}`,
    ...(voice
      ? [
          `🔊 ${voice.mode ?? 'auto'} · ${voiceModels[voice.model]?.label ?? voice.model ?? '?'} · ${voice.name ?? '?'}`,
        ]
      : []),
    // ⏰ one-off scheduled tasks, 🔁 recurring series (active and paused)
    `🕐 ${shared.timeZone ?? timeZone}${shared.scheduled ? ` · ⏰ ${shared.scheduled}` : ''}${shared.series ? ` · 🔁 ${shared.series}` : ''}`,
  ].join('\n');
}
