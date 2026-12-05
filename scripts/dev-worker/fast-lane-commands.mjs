/**
 * The chat commands in the fast lane (plan "Fast lane for the dev chat", "Commands: who handles what"): a message
 * starting with "/" never reaches Claude Code there (its built-in commands would answer). dev-bot keeps /up, /down,
 * /start; everything else is answered here, without waking the working worker:
 *
 * - per lane, with a lane switch (settings-commands.mjs, the same module the worker uses): /model, /effort,
 *   /autocompact, /mode;
 * - shared settings (state/settings.json `shared`): /voice (voice.mjs, its writes come back through setShared),
 *   /timezone; a running worker gets the change as a control message;
 * - from S3: /scheduled (cancel buttons), /plans (the plan file), /status (the pinned status of both lanes),
 *   /background (the worker's task records; a stop button per task of a running worker), /context (the plan windows and both lanes' context from
 *   state/status.json), /agents (the worker's running subagents from its progress record);
 * - /stop (interrupts the worker's running turn);
 * - /compact (compact-command.mjs, the same lane switch as in the worker): the fast lane compacts its own live
 *   session (compactOwn), or the worker's is compacted (passed to a running worker; a sleeping one is started only
 *   after the owner's button).
 *
 * Built around injected clients so it is tested without AWS, Telegram or Claude.
 */
import { createCompactCommand, keepPending } from './compact-command.mjs';
import {
  SCHEDULED_PREFIX,
  activateSeries,
  changeSeries,
  confirmationText,
  confirmUpdate,
  draftExpired,
  dropUpdate,
  isSeries,
  localWhen,
  pauseSeries,
  readScheduled,
  resumeSeries,
  retimeAllSeries,
  scheduledKey,
  seriesVersion,
  skipNext,
  unskipSeries,
  validTaskId,
} from './scheduled-tasks.mjs';
import { describeRule } from './recurrence.mjs';
import {
  isTimeZone,
  timeZoneChoices,
  validBackgroundTaskId,
  workerLiveness,
  workerReachable,
} from './session-state.mjs';
import { createSettingsCommands } from './settings-commands.mjs';
import {
  SETTINGS_KEY,
  contextWindow,
  controlText,
  formatWindow,
  resolveSettings,
  settingsUpdate,
  validControl,
} from './settings.mjs';
import { STATUS_KEY } from './status.mjs';
import {
  backgroundStopKeyboard,
  escapeHtml,
  planTitle,
  scheduledHtml,
  scheduledKeyboard,
  scheduledOrder,
  seriesConfirmKeyboard,
  unskipKeyboard,
  timeZoneZoneKeyboard,
} from './telegram-format.mjs';

export const META_KEY = 'state/meta.json';
export const PROGRESS_KEY = 'state/progress.json';
export const PLANS_PREFIX = 'plans/';
export const BACKGROUND_PREFIX = 'state/background/';
const PLANS_LIST_MAX = 10;

/** { name, argument } of a command message ("/model opus" → model, "opus"), or null when it is not one. */
export function parseCommand(text) {
  const value = String(text ?? '').trim();
  const match = /^\/([a-z_]+)(@\w+)?(?:\s+([\s\S]*))?$/i.exec(value);
  if (!match) return value.startsWith('/') ? { name: '', argument: '' } : null;
  return { name: match[1].toLowerCase(), argument: (match[3] ?? '').trim() };
}

const COMMAND_LIST =
  '/model, /effort, /autocompact, /mode, /voice, /timezone, /scheduled, /plans, /status, /context, /background, /agents, /stop, /compact, /up, /down';

/**
 * The command handlers. Clients:
 *   telegram: { say, sayHtml, editHtml, editButtons, sendFile }
 *   store: { get, getJson, list, delete, updateJson } (s3-objects.mjs)
 *   voice: { voiceCommand(argument), onVoiceButton(messageId, id, value) } (its setting writes call setShared)
 *   toWorker(message, reason): a message to the worker's queue through dev-bot (starts it if it sleeps)
 *   applyFastLane({ model, effort, autoCompactWindow }): the fast lane's live session takes a new setting
 *   ownContext(): the fast lane's live session's getContextUsage (null without one): its auto-compact window in force
 *   searchPlaces(query): geocoding (timezone-search.mjs); download(key, name): a local copy of an S3 object
 *   refreshStatus(): the pinned status sent again and pinned (/status)
 *   compactOwn(instructions): the fast lane compacts its own live session (/compact, ⚡ Лямбда)
 */
export function createFastLaneCommands({
  telegram,
  store,
  voice,
  toWorker,
  applyFastLane = async () => {},
  searchPlaces,
  download,
  refreshStatus = async () => {},
  compactOwn = async () => {},
  ownContext = async () => null,
  log = () => {},
}) {
  const progress = () => store.getJson(PROGRESS_KEY).catch(() => null);
  const meta = () => store.getJson(META_KEY).catch(() => null);
  // Running, busy or starting (it queues what comes before it is ready); a stale record is a worker that is gone
  const workerRunning = async () => workerReachable(await progress());
  const settings = async () =>
    resolveSettings(await store.getJson(SETTINGS_KEY).catch(() => null), await meta());

  /** A setting of the running worker as a control message (its text is the same command, as a fallback). */
  async function sendControl(patch) {
    const control = validControl(patch);
    if (control) await toWorker({ text: controlText(control), control }, 'налаштування');
  }

  const settingsCommands = createSettingsCommands({
    host: 'f',
    telegram,
    store,
    readMeta: meta,
    log,
    applyLive: async (lane, patch) => {
      const current = (await store.getJson(SETTINGS_KEY).catch(() => null)) ?? {};
      await applyFastLane(resolveSettings(settingsUpdate('f', patch)(current), null).fastLane);
      return true;
    },
    notifyOther: async (lane, patch) => {
      // The auto-compact window is no control message (dev-bot's control keys are a gate list): the worker reads it
      // from settings.json before its next turn, and Claude Code takes it at the worker's next start
      if ('autoCompactWindow' in patch) return 'робочий воркер застосує з наступного старту';
      if (await workerRunning()) {
        await sendControl(patch);
        return 'передано робочому воркеру: застосує одразу';
      }
      return 'робочий воркер застосує при наступному старті';
    },
    windowInForce: async (lane) => {
      if (lane === 'f') {
        const own = await ownContext().catch(() => null);
        if (own) return contextWindow(own);
      }
      // The other lane (or no live session here): its last figures in the pinned status record
      const status = await store.getJson(STATUS_KEY).catch(() => null);
      const figures = status?.[lane === 'f' ? 'fastLane' : 'worker'];
      if (lane === 'w' && !['running', 'busy'].includes(workerLiveness(await progress())))
        return null;
      return typeof figures?.ctxWindow === 'number'
        ? {
            window: figures.ctxWindow,
            source: figures.ctxWindowSource ?? null,
            threshold: figures.ctxThreshold ?? null,
          }
        : null;
    },
  });

  /** A shared setting (time zone, voice): settings.json, and the running worker gets it at once. */
  async function setShared(patch) {
    await store.updateJson(SETTINGS_KEY, settingsUpdate('s', patch));
    if (await workerRunning()) await sendControl(patch);
  }

  // ------------------------------------------------------------------------------------------ /timezone

  const localTime = (timeZone) =>
    new Date().toLocaleString('uk-UA', { timeZone, hour: '2-digit', minute: '2-digit' });

  async function setTimeZone(timeZone, place) {
    await setShared({ timeZone });
    // Series run at the owner's wall clock in the current zone: their next run moves with it at once (dev-bot also
    // re-times a series whose zone differs, should a write here fail)
    const moved = await retimeAllSeries(store, timeZone, log);
    await telegram.say(
      `🕐 Таймзона: ${timeZone}${place ? ` (${place})` : ''}, зараз ${localTime(timeZone)}.\n` +
        (moved ? `🔁 Регулярні задачі (${moved}) тепер за цим часом.\n` : '') +
        'Щоденний онкол лишається за розкладом у terraform (18:00 Europe/Warsaw).'
    );
  }

  async function timeZoneCommand(argument) {
    if (!argument) {
      const { timeZone } = (await settings()).shared;
      return telegram.say(
        `🕐 Робоча таймзона: ${timeZone}, зараз ${localTime(timeZone)}.\n/timezone <місто> або /timezone Europe/Kyiv — змінити`
      );
    }
    if (isTimeZone(argument)) return setTimeZone(argument, null);
    let results;
    try {
      results = await searchPlaces(argument);
    } catch (error) {
      log('geocoding failed', error);
      return telegram.say(
        '⚠️ Не вдалося знайти місто (геокодер недоступний). Можна вказати таймзону напряму: /timezone Europe/Kyiv'
      );
    }
    const { choices, auto, guessed } = timeZoneChoices(results, argument);
    if (!choices.length)
      return telegram.say(
        `🔎 Не знайшов «${argument}». Напиши інакше (наприклад англійською) або /timezone Europe/Kyiv`
      );
    if (auto && !guessed)
      return setTimeZone(auto, choices.length === 1 ? choices[0].label : argument);
    if (auto) {
      await setTimeZone(auto, choices[0].label);
      return telegram.sayHtml('🔁 Не те місто?', timeZoneZoneKeyboard(choices.slice(1)));
    }
    return telegram.sayHtml(
      `🔎 Знайшов кілька «${escapeHtml(argument)}». Яке місто?`,
      timeZoneZoneKeyboard(choices)
    );
  }

  // ------------------------------------------------------------------------------------------ /scheduled

  /** One-off tasks and series (expired drafts left out), in the order /scheduled numbers them. */
  async function scheduledTasks() {
    const now = Date.now();
    const tasks = (await readScheduled(store, log)).filter(
      (task) => task.id && (isSeries(task) ? !draftExpired(task, now) : task.dueAt)
    );
    return scheduledOrder(tasks);
  }

  async function reportScheduled(messageId) {
    const tasks = await scheduledTasks();
    const { timeZone } = (await settings()).shared;
    const html = scheduledHtml(tasks, timeZone);
    const keyboard = scheduledKeyboard(tasks, { seriesButtons: true, timeZone });
    if (messageId) return telegram.editHtml(messageId, html, keyboard);
    return telegram.sayHtml(html, keyboard);
  }

  // ------------------------------------------------------------------------------------------ recurring series

  /**
   * The confirmation of a draft or of a change waiting (scheduled-tasks.mjs confirmationText) with ✅ / ✖️ buttons;
   * sent by the fast lane's handler right after schedule_add / schedule_update, and for a draft the worker wrote when
   * dev-bot invokes the fast lane ({"action": "confirm_series"}). A draft is marked `announcedAt`. Returns true when
   * a confirmation was sent.
   */
  async function announceSeries(id, { tainted = false } = {}) {
    const taskId = validTaskId(id);
    if (!taskId) return false;
    const record = await store.getJson(scheduledKey(taskId)).catch(() => null);
    if (!isSeries(record) || draftExpired(record, Date.now())) return false;
    if (record.state !== 'draft' && !record.pending) return false;
    const { timeZone } = (await settings()).shared;
    const version = seriesVersion(record);
    await telegram.sayHtml(
      escapeHtml(confirmationText(record, { zone: timeZone, tainted })),
      seriesConfirmKeyboard(taskId, { update: record.state !== 'draft', version })
    );
    // Marked as announced, so dev-bot's tick does not ask for the same confirmation again (it asks for drafts and
    // changes the worker wrote, which carry no mark), and as untrusted when this turn read web or log text, so the
    // warning stays when the confirmation is sent again (/scheduled, a press on an outdated one). Only the version
    // shown is marked: a draft or a change rewritten meanwhile stays unmarked and gets its own confirmation.
    const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const mark = (part) =>
      part.announcedAt && (part.untrusted || !tainted)
        ? null
        : {
            ...part,
            announcedAt: part.announcedAt ?? stamp,
            ...(tainted ? { untrusted: true } : {}),
          };
    const marked = (current) => {
      if (seriesVersion(current) !== version) return null;
      if (current.state === 'draft' && !current.pending) {
        const next = mark(current);
        return next && { record: next };
      }
      const pending = current.pending && mark(current.pending);
      return pending && { record: { ...current, pending } };
    };
    if (marked(record))
      await changeSeries(
        store,
        taskId,
        (current) => marked(current) ?? { error: 'nothing to mark' }
      ).catch((error) => log(`series ${taskId}: confirmation mark not written`, error));
    return true;
  }

  /**
   * A series button (`series:<id>:<action>`): from a confirmation (ok / no / upd-ok / upd-no: the owner's ✅ is what
   * activates a series or applies a change) or from /scheduled (pause / resume / skip / del). Conditional writes: a
   * record that changed meanwhile is shown again instead of being written over.
   */
  async function seriesButton(messageId, id, value) {
    const taskId = validTaskId(id);
    const [action, version] = String(value ?? '').split(':');
    const fromConfirmation = ['ok', 'no', 'upd-ok', 'upd-no'].includes(action);
    if (fromConfirmation) await telegram.editButtons(messageId);
    if (!taskId) return telegram.say('ℹ️ Це питання вже неактуальне');
    if (action === 'show') {
      // /scheduled: the full confirmation (rule, dates, task, warning) with its own versioned ✅
      if (await announceSeries(taskId)) return true;
      return reportScheduled(messageId);
    }
    const { timeZone } = (await settings()).shared;
    const now = Date.now();
    // ✅ applies only the version the owner was shown; a record rewritten since is shown again (below)
    const shown = (record, apply) =>
      seriesVersion(record) === version
        ? apply(record)
        : { stale: true, error: 'changed since shown' };
    const operations = {
      ok: (record) =>
        shown(record, () =>
          draftExpired(record, now)
            ? { delete: true, expired: true }
            : activateSeries(record, now, timeZone)
        ),
      no: (record) =>
        record.state === 'draft' ? { delete: true } : { error: 'the series is no longer a draft' },
      'upd-ok': (record) => shown(record, () => confirmUpdate(record, now, timeZone)),
      'upd-no': (record) => dropUpdate(record),
      pause: (record) => pauseSeries(record),
      resume: (record) => resumeSeries(record, now, timeZone),
      skip: (record) => {
        const out = skipNext(record, now, timeZone);
        return out.finished ? { ...out, delete: true } : out;
      },
      // `series:<id>:unskip[:YYYYMMDD]`: the date under a skip message, none from /scheduled (the nearest ahead)
      unskip: (record) =>
        unskipSeries(
          record,
          {
            date: /^\d{8}$/.test(version ?? '')
              ? `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6)}`
              : undefined,
          },
          now,
          timeZone
        ),
      del: () => ({ delete: true }),
    };
    if (!operations[action]) return telegram.say('ℹ️ Це питання вже неактуальне');
    const result = await changeSeries(store, taskId, operations[action]).catch((error) => {
      log(`series ${taskId} ${action} failed`, error);
      return { error: String(error?.message ?? error) };
    });
    log(`series ${taskId}: ${action} by the owner's button: ${result.error ?? 'done'}`);
    if (result.conflict || result.stale) {
      await telegram.say(
        result.stale
          ? 'ℹ️ Серія змінилась після того, як я її показав: нічого не застосовано, ось актуальна'
          : 'ℹ️ Серія змінилась, поки ти натискав: ось актуальна'
      );
      if (fromConfirmation && (await announceSeries(taskId))) return true;
      return reportScheduled();
    }
    if (result.error && !result.before) return telegram.say('ℹ️ Цієї серії вже немає: /scheduled');
    if (!fromConfirmation) {
      if (result.skipped && result.deleted)
        await telegram.say(
          `⏭ Пропускаю повтор ${result.skipped}; більше повторів немає, серію видалено`
        );
      else if (result.skipped)
        // A skip can be undone (owner, 2026-12-02): the button brings this date back
        await telegram.sayHtml(
          escapeHtml(`⏭ Пропускаю повтор ${result.skipped}`),
          unskipKeyboard(taskId, result.skipped)
        );
      else if (result.restored)
        await telegram.say(
          `↩️ Повертаю повтор ${result.restored}` +
            (result.record?.state === 'active' && result.record.dueAt
              ? `; наступний: ${localWhen(result.record.dueAt, timeZone)}`
              : '')
        );
      else if (result.error) await telegram.say(`ℹ️ Не вийшло: ${result.error}`);
      return reportScheduled(messageId);
    }
    const before = result.before;
    if (result.error) return telegram.say(`ℹ️ Не вийшло: ${result.error}`);
    if (action === 'ok') {
      if (result.expired)
        return telegram.say('ℹ️ Чернетка застаріла (більше доби): попроси створити серію ще раз');
      return telegram.say(
        `✅ Серію створено: ${describeRule(result.record.repeat)} — ${String(before.text).slice(0, 200)}.\n` +
          `Перший запуск: ${localWhen(result.record.dueAt, timeZone)}`
      );
    }
    if (action === 'no') return telegram.say('✖️ Чернетку видалено, серії не буде');
    if (action === 'upd-ok')
      return telegram.say(
        `✅ Серію змінено: ${describeRule(result.record.repeat)} — ${String(result.record.text).slice(0, 200)}` +
          (result.record.state === 'active'
            ? `.\nНаступний запуск: ${localWhen(result.record.dueAt, timeZone)}`
            : '')
      );
    return telegram.say('✖️ Зміну скасовано: серія як була');
  }

  // ------------------------------------------------------------------------------------------ /plans

  async function plansListed() {
    const keys = (await store.list(PLANS_PREFIX)).filter((key) => key.endsWith('.md'));
    return keys
      .map((key) => key.slice(PLANS_PREFIX.length))
      .sort((a, b) => (a.slice(0, -3) < b.slice(0, -3) ? 1 : -1))
      .slice(0, PLANS_LIST_MAX);
  }

  async function reportPlans() {
    const names = await plansListed();
    if (!names.length)
      return telegram.say(
        '📋 Збережених планів немає (вони зʼявляються в режимі plan: /mode plan)'
      );
    const texts = await Promise.all(
      names.map(async (name) => (await store.get(`${PLANS_PREFIX}${name}`)) ?? '')
    );
    const lines = names.map((name, i) => {
      const title = planTitle(texts[i]) || name;
      const decision = texts[i].match(/_Decision \([^)]*\): (.*)_\s*$/)?.[1] ?? 'not decided';
      return `<b>${i + 1}.</b> ${escapeHtml(title)}\n<i>${escapeHtml(name.slice(0, 16).replace('T', ' '))} · ${escapeHtml(decision)}</i>`;
    });
    return telegram.sayHtml(`📋 <b>Плани</b> (s3: ${PLANS_PREFIX})\n\n${lines.join('\n')}`, {
      inline_keyboard: [
        names.map((_, i) => ({ text: String(i + 1), callback_data: `plans:${i}` })),
      ],
    });
  }

  async function sendPlan(index) {
    const name = (await plansListed())[index];
    if (!name) return telegram.say('ℹ️ Цього плану вже немає в списку: /plans');
    return telegram.sendFile(await download(`${PLANS_PREFIX}${name}`, name));
  }

  // ------------------------------------------------------------------------------------------ the worker's records

  const sinceText = (iso) => (iso ? `з ${String(iso).slice(11, 16)} UTC` : '');

  /**
   * `/background`: the running worker's tasks (progress record) with a stop button each (a control message
   * `stopTask`), or the ones a stopped run left (its records).
   */
  async function reportBackground() {
    const record = await progress();
    if (['running', 'busy'].includes(workerLiveness(record))) {
      const tasks = record.backgroundTasks ?? [];
      if (!tasks.length) return telegram.say('🧵 Фонових задач у робочого воркера немає');
      const lines = [
        `🧵 Фонові задачі робочого воркера (${tasks.length}):`,
        ...tasks.map(
          (task, i) =>
            `${i + 1}. ${escapeHtml(task.type)}: ${escapeHtml(task.description)} (${sinceText(task.since)})`
        ),
      ];
      return telegram.sayHtml(lines.join('\n'), backgroundStopKeyboard(tasks));
    }
    const keys = (await store.list(BACKGROUND_PREFIX)).filter((key) => key.endsWith('.json'));
    if (!keys.length) return telegram.say('🧵 Робочий воркер спить, фонових задач немає');
    const records = [];
    for (const key of keys.slice(0, 20)) {
      try {
        records.push(JSON.parse((await store.get(key)) ?? '{}'));
      } catch {
        // an unreadable record is skipped
      }
    }
    return telegram.say(
      [
        `🧵 Робочий воркер спить; незавершені фонові задачі попереднього запуску (${records.length}), запропонує відновити при старті:`,
        ...records.map(
          (task, i) =>
            `${i + 1}. ${task.description || task.command || task.prompt || task.taskId} (${sinceText(task.startedAt)})`
        ),
      ].join('\n')
    );
  }

  /** `/context`: Claude's plan windows and each lane's context, as both lanes last saw them (state/status.json). */
  async function reportContext() {
    const status = (await store.getJson(STATUS_KEY).catch(() => null)) ?? {};
    const windows = status.shared?.windows ?? {};
    const { timeZone } = (await settings()).shared;
    const time = (unix, withDay) =>
      unix
        ? new Date(unix * 1000).toLocaleString('uk-UA', {
            timeZone,
            ...(withDay ? { weekday: 'short' } : {}),
            hour: '2-digit',
            minute: '2-digit',
          })
        : '?';
    const window = (name, label, withDay) =>
      windows[name]
        ? `${label} ${Math.round(windows[name].utilization * 100)}% ↻${time(windows[name].resetsAt, withDay)}`
        : `${label} ?`;
    const ctx = (lane) => {
      const figures = status[lane] ?? {};
      const used =
        typeof figures.ctx === 'number'
          ? `ctx ${Math.round(figures.ctx)}% (на ${String(figures.updatedAt ?? '').slice(11, 16)} UTC)`
          : 'ctx ?';
      // The auto-compact window and where compaction starts (getContextUsage, as the lane last saw it)
      const window =
        typeof figures.ctxWindow === 'number'
          ? ` · вікно ${formatWindow(figures.ctxWindow)}${typeof figures.ctxThreshold === 'number' ? `, стиснення з ~${formatWindow(figures.ctxThreshold)}` : ''}`
          : '';
      return `${used}${window}`;
    };
    return telegram.say(
      [
        `📊 ${window('five_hour', '5 год', false)} · ${window('seven_day', 'тиждень', true)}`,
        `🛠 Робочий воркер: ${ctx('worker')}`,
        `⚡ Лямбда: ${ctx('fastLane')}`,
      ].join('\n')
    );
  }

  /**
   * `/agents`: switching to a subagent and seeing its messages (forks included) needs the worker's live session, so a
   * running worker (free or busy) gets the command itself, as `/compact`, and answers with its own list and switch
   * buttons (worker.mjs AGENTS_COMMAND). Since dev-bot sends every message here (2026-11-16) the fast lane only
   * listed them, and the view was out of reach (owner, 2026-12-04). A sleeping worker has no subagents. If the
   * hand-over fails, the list from the worker's progress record.
   */
  async function reportAgents() {
    const record = await progress();
    if (!['running', 'busy'].includes(workerLiveness(record)))
      return telegram.say('🤖 Робочий воркер спить: субагентів немає');
    // Only for the running worker: dev-bot does not start one for it (start: false); dev-bot shows the hand-over.
    // toWorker answers a failure with a "Handing over failed" text (or throws)
    const handed = await toWorker(
      { text: '/agents', start: false },
      'показати субагентів (/agents)'
    ).catch((error) => {
      log('/agents hand-over failed', error);
      return 'Handing over failed';
    });
    if (!/^Handing over failed/.test(String(handed ?? ''))) return true;
    const agents = record.agents ?? [];
    if (!agents.length) return telegram.say('🤖 У робочого воркера зараз немає субагентів');
    return telegram.say(
      [
        `🤖 Субагенти робочого воркера (${agents.length}):`,
        ...agents.map((agent, i) => `${i + 1}. ${agent.description} (${sinceText(agent.since)})`),
        'Не вдалося передати /agents воркеру: спробуй ще раз, щоб перемкнутися на субагента.',
      ].join('\n')
    );
  }

  /** A /background stop button: the running worker stops that task (control message `stopTask`). */
  async function stopBackgroundTask(messageId, id) {
    await telegram.editButtons(messageId);
    const taskId = validBackgroundTaskId(id);
    const record = await progress();
    const task = (record?.backgroundTasks ?? []).find((item) => item.id === taskId);
    if (!taskId || !['running', 'busy'].includes(workerLiveness(record)) || !task)
      return telegram.say('ℹ️ Цієї фонової задачі вже немає: /background');
    const control = validControl({ stopTask: taskId });
    await toWorker({ text: controlText(control), control }, 'зупинити фонову задачу');
    return telegram.say(`⏹ Передав робочому воркеру: зупинити «${task.description || task.type}»`);
  }

  async function stopCommand() {
    const record = await progress();
    // A stale record (a crashed worker) is not running anything: /stop must never start one
    if (workerLiveness(record) !== 'busy')
      return telegram.say('ℹ️ Робочий воркер зараз нічого не виконує');
    await toWorker(
      { text: '/stop', interrupt: true, start: false, reason: 'the owner sent /stop' },
      'зупинити поточну задачу'
    );
    return telegram.say('⏹ Передав робочому воркеру: зупинити поточну задачу');
  }

  /** Instructions of "start the worker and compact?" questions (token -> text), kept for the owner's button. */
  const pendingWorkerCompact = new Map();

  /**
   * The worker's `/compact` (the lane switch's `🛠`): needs the worker's session; a sleeping worker is started only
   * after the owner's button.
   */
  async function compactWorker(instructions) {
    const text = `/compact${instructions ? ` ${instructions}` : ''}`;
    if (await workerRunning()) {
      // Only for the running worker: dev-bot does not start one for it (start: false)
      await toWorker({ text, start: false }, 'стиснути контекст');
      return telegram.say('🗜 Передав робочому воркеру: стиснути контекст');
    }
    const yes = instructions
      ? `compact:yes:${keepPending(pendingWorkerCompact, instructions)}`
      : 'compact:yes';
    return telegram.sayHtml('🗜 Робочий воркер спить. Підняти воркер і стиснути контекст?', {
      inline_keyboard: [
        [
          { text: '✅ Підняти і стиснути', callback_data: yes },
          { text: '✖️ Ні', callback_data: 'compact:no' },
        ],
      ],
    });
  }

  /** `/compact` [instructions]: whose context, with the lane switch (compact-command.mjs). */
  const compact = createCompactCommand({
    telegram,
    log,
    compactLane: (lane, instructions) =>
      lane === 'f' ? compactOwn(instructions) : compactWorker(instructions),
  });

  /** Handle a command message; true when it was one (it never goes to Claude Code). */
  async function handleCommand(text) {
    const command = parseCommand(text);
    if (!command) return false;
    const { name, argument } = command;
    if (await settingsCommands.handleCommand(name, argument)) return true;
    const handlers = {
      voice: () => voice.voiceCommand(argument),
      timezone: () => timeZoneCommand(argument),
      scheduled: () => reportScheduled(),
      plans: () => reportPlans(),
      // The pinned status of both lanes, sent again at the bottom and pinned (as the worker's /status)
      status: () => refreshStatus(),
      background: () => reportBackground(),
      context: () => reportContext(),
      agents: () => reportAgents(),
      stop: () => stopCommand(),
      compact: () => compact.handleCommand(argument),
    };
    if (handlers[name]) await handlers[name]();
    else await telegram.say(`ℹ️ Такої команди не знаю. Є: ${COMMAND_LIST}`);
    return true;
  }

  /** A button of these commands (callback data without the f| prefix, parsed); true when it was one. */
  async function handleCallback(messageId, parsed) {
    if (await settingsCommands.handleCallback(messageId, parsed)) return true;
    if (await compact.handleCallback(messageId, parsed)) return true;
    const { kind, id, value } = parsed;
    if (kind === 'voice') {
      await voice.onVoiceButton(messageId, id, value);
      return true;
    }
    if (kind === 'tz') {
      await telegram.editButtons(messageId);
      if (id === 'z' && isTimeZone(value)) await setTimeZone(value, null);
      else await telegram.say('ℹ️ Це питання вже неактуальне');
      return true;
    }
    if (kind === 'series') {
      await seriesButton(messageId, id, value);
      return true;
    }
    if (kind === 'sch') {
      const task = validTaskId(id);
      if (task) {
        log(`scheduled task ${task} cancelled by the owner's button`);
        await store
          .delete(`${SCHEDULED_PREFIX}${task}.json`)
          .catch((error) => log('cancel failed', error));
      }
      await reportScheduled(messageId);
      return true;
    }
    if (kind === 'plans') {
      await sendPlan(Number(id));
      return true;
    }
    if (kind === 'bgs') {
      await stopBackgroundTask(messageId, id);
      return true;
    }
    if (kind === 'compact') {
      await telegram.editButtons(messageId);
      if (id === 'yes') {
        // Its instructions were kept for the button; gone (another sandbox): asked again rather than dropped
        if (value && !pendingWorkerCompact.has(value)) {
          await telegram.say('ℹ️ Це питання вже неактуальне: надішли /compact ще раз');
          return true;
        }
        const instructions = value ? pendingWorkerCompact.get(value) : '';
        pendingWorkerCompact.delete(value);
        // The owner confirmed starting the worker for it (the default start of a hand-over)
        await toWorker(
          { text: `/compact${instructions ? ` ${instructions}` : ''}` },
          'стиснути контекст'
        );
        await telegram.say('🗜 Піднімаю робочий воркер: він стисне контекст');
      }
      return true;
    }
    return false;
  }

  return { handleCommand, handleCallback, setShared, reportScheduled, announceSeries };
}
