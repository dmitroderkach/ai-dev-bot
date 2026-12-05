/**
 * Inline keyboards and the HTML texts that go with them (questions, plan approval, permission prompts, /mode, /model,
 * /effort, /voice, /scheduled, series confirmations, /background, /timezone), without side effects.
 */
import {
  BUTTON_TEXT_MAX,
  DEFAULT_MODE,
  LANES,
  MODES,
  VOICE_MODE_ABOUT,
  VOICE_MODELS,
  type LaneCode,
} from '../constants/chat';
import type { ScheduledRecord } from '../types/scheduled';
import type { InlineButton, InlineKeyboard } from '../types/telegram';
import type { AskQuestion, ModelChoice } from '../types/chat';
import { isSeries, seriesLine, skippedAhead } from './ScheduledTasks';
import { CALLBACK_DATA_MAX, callbackData, escapeHtml } from './TelegramFormat';

const PREVIEW_MAX = 600;
const COMMAND_SHOWN_MAX = 1500;
const CONTENT_SHOWN_MAX = 1200;
const REASON_SHOWN_MAX = 300;
const TASK_TEXT_MAX = 300;
const ROW_OF_TWO = 2;
const ROW_OF_THREE = 3;

/** Telegram limits button text to 64 characters; keep labels short on a phone anyway. */
const buttonText = (text: string): string =>
  text.length > BUTTON_TEXT_MAX ? `${text.slice(0, BUTTON_TEXT_MAX - 1)}…` : text;

/**
 * Keyboard of one AskUserQuestion question: one option per row ("☑️" marks the picked ones of a multi-select), then
 * "Done" for a multi-select and "Own answer".
 */
export function questionKeyboard(
  id: string,
  index: number,
  question: AskQuestion,
  picked: Set<number> = new Set()
): InlineKeyboard {
  const rows: InlineButton[][] = question.options.map((option, i) => [
    {
      text: buttonText(
        `${question.multiSelect ? (picked.has(i) ? '☑️ ' : '⬜ ') : ''}${option.label}`
      ),
      callback_data: callbackData('q', id, `${index}.${i}`),
    },
  ]);
  if (question.multiSelect) {
    rows.push([{ text: '✅ Готово', callback_data: callbackData('q', id, `${index}.done`) }]);
  }
  // A buttons-only question (the fast lane's taint gate) has no "own answer": a text message stays a message
  if (!question.buttonsOnly)
    rows.push([{ text: '✏️ Свій варіант', callback_data: callbackData('q', id, `${index}.own`) }]);
  return { inline_keyboard: rows };
}

/** The text of one AskUserQuestion question (HTML): header, question, options with their descriptions. */
export function questionHtml(question: AskQuestion, index: number, total: number): string {
  const lines = [
    `❓ <b>${escapeHtml(question.header || 'Питання')}</b>${total > 1 ? ` (${index + 1}/${total})` : ''}`,
    escapeHtml(question.question),
    '',
  ];
  question.options.forEach((option, i) => {
    lines.push(`<b>${i + 1}. ${escapeHtml(option.label)}</b>`);
    if (option.description) lines.push(escapeHtml(option.description));
    if (option.preview)
      lines.push(`<pre>${escapeHtml(String(option.preview).slice(0, PREVIEW_MAX))}</pre>`);
  });
  lines.push(
    '',
    question.multiSelect
      ? '<i>Можна кілька: познач і натисни «Готово», або напиши свою відповідь.</i>'
      : '<i>Натисни варіант або напиши свою відповідь.</i>'
  );
  return lines.join('\n');
}

export function planKeyboard(id: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: '✅ Так, auto', callback_data: callbackData('p', id, 'auto') }],
      [{ text: '🚀 Так, bypass', callback_data: callbackData('p', id, 'bypass') }],
      [{ text: '✋ Так, manual', callback_data: callbackData('p', id, 'manual') }],
      [{ text: '✏️ Доопрацювати', callback_data: callbackData('p', id, 'revise') }],
    ],
  };
}

export function permissionKeyboard(id: string, canAlwaysAllow: boolean): InlineKeyboard {
  const row = [
    { text: '✅ Дозволити', callback_data: callbackData('perm', id, 'allow') },
    { text: '❌ Відхилити', callback_data: callbackData('perm', id, 'deny') },
  ];
  return {
    inline_keyboard: canAlwaysAllow
      ? [
          row,
          [
            {
              text: '♾ Дозволяти до кінця сесії',
              callback_data: callbackData('perm', id, 'always'),
            },
          ],
        ]
      : [row],
  };
}

export function modeKeyboard(current: string): InlineKeyboard {
  return {
    inline_keyboard: Object.entries(MODES).map(([name, mode]) => [
      {
        text: `${name === current ? '✓ ' : ''}${mode.emoji} ${mode.label}${name === DEFAULT_MODE ? ' (дефолт)' : ''}`,
        callback_data: callbackData('mode', name),
      },
    ]),
  };
}

export function modeText(current: string): string {
  return [
    `Режим: ${MODES[current].emoji} <b>${current}</b>`,
    '',
    ...Object.entries(MODES).map(
      ([name, mode]) => `${mode.emoji} <b>${name}</b>: ${escapeHtml(mode.about)}`
    ),
    '',
    '<i>Або текстом: /mode bypass | auto | manual | plan</i>',
  ].join('\n');
}

/** `/voice` keyboard: the reply mode, the speech model, the voices (current ones marked), samples and comparison. */
export function voiceKeyboard(
  voices: readonly string[],
  mode: string,
  current: string,
  model = 'chirp3'
): InlineKeyboard {
  const mark = (on: boolean) => (on ? '✓ ' : '');
  const rows: InlineButton[][] = [
    Object.keys(VOICE_MODE_ABOUT).map((name) => ({
      text: `${mark(name === mode)}${name}`,
      callback_data: callbackData('voice', 'mode', name),
    })),
  ];
  const models = Object.entries(VOICE_MODELS);
  for (let i = 0; i < models.length; i += ROW_OF_TWO)
    rows.push(
      models.slice(i, i + ROW_OF_TWO).map(([key, { label }]) => ({
        text: `${mark(key === model)}${label}`,
        callback_data: callbackData('voice', 'model', key),
      }))
    );
  for (let i = 0; i < voices.length; i += ROW_OF_THREE)
    rows.push(
      voices.slice(i, i + ROW_OF_THREE).map((name) => ({
        text: `${mark(name === current)}${name}`,
        callback_data: callbackData('voice', 'name', name),
      }))
    );
  rows.push([
    { text: '🔈 Зразки голосів', callback_data: callbackData('voice', 'samples') },
    { text: '🎧 Порівняти моделі', callback_data: callbackData('voice', 'compare') },
  ]);
  return { inline_keyboard: rows };
}

export function voiceText(mode: string, current: string, model = 'chirp3', usage = ''): string {
  return [
    `🔊 Голосові відповіді: <b>${escapeHtml(mode)}</b> · модель <b>${escapeHtml(VOICE_MODELS[model]?.label ?? model)}</b> · голос <b>${escapeHtml(current)}</b>`,
    ...(usage ? [escapeHtml(usage)] : []),
    '',
    ...Object.entries(VOICE_MODE_ABOUT).map(([name, about]) => `<b>${name}</b>: ${about}`),
    '',
    '<i>Вибір моделі чи голосу надсилає зразок. «Порівняти моделі» — одне речення всіма моделями. Або текстом: /voice auto | on | off | samples | compare | &lt;імʼя&gt;</i>',
  ].join('\n');
}

/** The details a permission prompt shows. */
export interface PermissionDetails {
  title?: string;
  agentID?: string;
  description?: string;
  decisionReason?: string;
}

/** What a permission prompt asks for, in one HTML message: the action and its details (command, file, diff). */
export function permissionHtml(
  toolName: string,
  input: Record<string, unknown> = {},
  options: PermissionDetails = {}
): string {
  const title = options.title || `Claude хоче використати ${toolName}`;
  const lines = [`🔐 <b>${escapeHtml(title)}</b>`];
  if (options.agentID) lines.push(`<i>субагент ${escapeHtml(options.agentID)}</i>`);
  if (options.description) lines.push(escapeHtml(options.description));
  if (typeof input.command === 'string') {
    lines.push(`<pre>${escapeHtml(input.command.slice(0, COMMAND_SHOWN_MAX))}</pre>`);
    if (input.description) lines.push(`<i>${escapeHtml(input.description)}</i>`);
  } else if (typeof input.file_path === 'string') {
    lines.push(`<code>${escapeHtml(input.file_path)}</code>`);
    if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
      const diff = [
        ...input.old_string.split('\n').map((line) => `- ${line}`),
        ...input.new_string.split('\n').map((line) => `+ ${line}`),
      ].join('\n');
      lines.push(`<pre>${escapeHtml(diff.slice(0, COMMAND_SHOWN_MAX))}</pre>`);
    } else if (typeof input.content === 'string') {
      lines.push(`<pre>${escapeHtml(input.content.slice(0, CONTENT_SHOWN_MAX))}</pre>`);
    }
  } else if (Object.keys(input).length) {
    lines.push(
      `<pre>${escapeHtml(JSON.stringify(input, null, 1).slice(0, COMMAND_SHOWN_MAX))}</pre>`
    );
  }
  if (options.decisionReason)
    lines.push(`<i>${escapeHtml(String(options.decisionReason).slice(0, REASON_SHOWN_MAX))}</i>`);
  lines.push('', '<i>Або напиши текстом, що зробити натомість (це відхилить дію).</i>');
  return lines.join('\n');
}

/**
 * `/model` buttons: one per model (by index: model ids can be long), the current one marked. `lane` (the fast lane's
 * lane switch) goes into the callback data as its value.
 */
export function modelKeyboard(
  models: readonly ModelChoice[],
  current: string,
  { lane }: { lane?: LaneCode } = {}
): InlineKeyboard {
  return {
    inline_keyboard: models.map((model, i) => [
      {
        text: buttonText(
          `${model.value === current ? '✓ ' : ''}${model.displayName || model.value}`
        ),
        callback_data: lane
          ? callbackData('model', String(i), lane)
          : callbackData('model', String(i)),
      },
    ]),
  };
}

export function modelText(
  models: readonly ModelChoice[],
  current: string,
  { header = 'Модель' }: { header?: string } = {}
): string {
  return [
    `${header}: <b>${escapeHtml(current)}</b>`,
    '',
    ...models.map(
      (model) =>
        `<b>${escapeHtml(model.displayName || model.value)}</b> <code>${escapeHtml(model.value)}</code>${model.description ? `\n${escapeHtml(model.description)}` : ''}`
    ),
    '',
    '<i>Або текстом: /model &lt;назва&gt;</i>',
  ].join('\n');
}

/**
 * `/effort` buttons: the levels the model supports and "default" (the model's own), the current one marked. `lane`:
 * as in modelKeyboard.
 */
export function effortKeyboard(
  levels: readonly string[],
  current: string | null,
  { lane }: { lane?: LaneCode } = {}
): InlineKeyboard {
  const mark = (level: string) => (level === current ? '✓ ' : '');
  const data = (level: string) =>
    lane ? callbackData('effort', level, lane) : callbackData('effort', level);
  return {
    inline_keyboard: [
      levels.map((level) => ({ text: `${mark(level)}${level}`, callback_data: data(level) })),
      [{ text: `${current ? '' : '✓ '}за замовчуванням моделі`, callback_data: data('default') }],
    ],
  };
}

/** The lane switch under the fast lane's `/model` and `/effort` buttons: shows the other lane's setting. */
export function laneSwitchRow(kind: string, lane: LaneCode): InlineButton[] {
  const other: LaneCode = lane === 'w' ? 'f' : 'w';
  return [
    {
      text: `${LANES[other].emoji} Показати для: ${LANES[other].name}`,
      callback_data: callbackData(kind, 'show', other),
    },
  ];
}

/** `/compact`'s lane switch (`cmp:<lane>[:<token>]`). */
export function compactKeyboard(token: string | null = null): InlineKeyboard {
  const button = (lane: LaneCode, label: string) => ({
    text: `${LANES[lane].emoji} ${label}`,
    callback_data: callbackData('cmp', lane, ...(token ? [token] : [])),
  });
  return { inline_keyboard: [[button('f', 'Лямбда'), button('w', 'Робочий воркер')]] };
}

/**
 * `/scheduled`: the recurring series first (seriesLine: the rule, the task, the next run or the state), then the
 * one-off tasks by time. `tasks` in the order the keyboard numbers them (scheduledOrder).
 */
export function scheduledHtml(tasks: ScheduledRecord[], timeZone: string): string {
  if (!tasks.length)
    return '⏰ Запланованих задач немає. Напиши, наприклад: «о 18:00 перевір CI» або «щопонеділка о 9 підсумуй PR».';
  return [
    `⏰ <b>Заплановані задачі</b> (${escapeHtml(timeZone)})`,
    '',
    ...tasks.map((task, i) => {
      if (isSeries(task)) return `<b>${i + 1}.</b> ${escapeHtml(seriesLine(task, timeZone))}`;
      const when = new Date(String(task.dueAt)).toLocaleString('uk-UA', {
        timeZone,
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      return `<b>${i + 1}.</b> ${escapeHtml(when)} — ${escapeHtml(String(task.text).slice(0, TASK_TEXT_MAX))}`;
    }),
  ].join('\n');
}

/** The order of /scheduled: series (by their next run, drafts and paused last), then one-off tasks by time. */
export function scheduledOrder(tasks: ScheduledRecord[]): ScheduledRecord[] {
  const rank: Record<string, number> = { active: 0, draft: 1, paused: 2 };
  const unranked = 3;
  const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const series = tasks
    .filter(isSeries)
    .sort(
      (a, b) =>
        (rank[String(a.state)] ?? unranked) - (rank[String(b.state)] ?? unranked) ||
        by(String(a.dueAt ?? a.createdAt ?? ''), String(b.dueAt ?? b.createdAt ?? ''))
    );
  const oneOff = tasks
    .filter((task) => !isSeries(task) && task.dueAt)
    .sort((a, b) => by(String(a.dueAt), String(b.dueAt)));
  return [...series, ...oneOff];
}

/**
 * The buttons of /scheduled: a cancel button per one-off task (`sch:<id>`); with `seriesButtons` (the fast lane, which
 * handles `series:` presses) rows per series: a draft ✅ / ✖️, a change waiting ✅ / ✖️, an active series "⏸ Пауза" /
 * "⏭ Пропустити" and, on its own row, "🗑 Скасувати серію", a paused one "▶️ Продовжити" and the same cancel row. The
 * worker (no series buttons) offers the cancel button for a series too (`sch:` deletes the record).
 */
export function scheduledKeyboard(
  tasks: ScheduledRecord[],
  {
    seriesButtons = false,
    timeZone = 'Europe/Warsaw',
    now = Date.now(),
  }: { seriesButtons?: boolean; timeZone?: string; now?: number } = {}
): InlineKeyboard {
  return {
    inline_keyboard: tasks.flatMap((task, i) => {
      const n = i + 1;
      if (!isSeries(task) || !seriesButtons)
        return [
          [
            {
              text: isSeries(task) ? `🗑 Скасувати серію ${n}` : `🗑 Скасувати ${n}`,
              callback_data: callbackData('sch', task.id),
            },
          ],
        ];
      const button = (text: string, action: string) => ({
        text,
        callback_data: callbackData('series', task.id, action),
      });
      // A draft or a change waiting: the confirm button sends the full confirmation (its own ✅ carries the version)
      if (task.state === 'draft')
        return [[button(`🔎 Створити ${n}`, 'show'), button(`✖️ Скасувати ${n}`, 'no')]];
      if (task.pending)
        return [[button(`🔎 Змінити ${n}`, 'show'), button(`✖️ Не змінювати ${n}`, 'upd-no')]];
      const cancel = [button(`🗑 Скасувати серію ${n}`, 'del')];
      // A skipped occurrence still ahead can be brought back (the nearest one; the line lists them all)
      const unskip = skippedAhead(task, now, timeZone).length
        ? [[button(`↩️ Повернути пропуск ${n}`, 'unskip')]]
        : [];
      if (task.state === 'paused')
        return [[button(`▶️ Продовжити ${n}`, 'resume')], ...unskip, cancel];
      return [
        [button(`⏸ Пауза ${n}`, 'pause'), button(`⏭ Пропустити ${n}`, 'skip')],
        ...unskip,
        cancel,
      ];
    }),
  };
}

/**
 * The buttons under a series confirmation (a draft, or a change waiting: `update`), with the version shown
 * (seriesVersion): ✅ applies only that version.
 */
export function seriesConfirmKeyboard(
  id: string,
  { update = false, version }: { update?: boolean; version?: string } = {}
): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        {
          text: update ? '✅ Змінити' : '✅ Створити',
          callback_data: callbackData('series', id, update ? 'upd-ok' : 'ok', version),
        },
        {
          text: '✖️ Скасувати',
          callback_data: callbackData('series', id, update ? 'upd-no' : 'no', version),
        },
      ],
    ],
  };
}

/** A background task of the worker as its progress record lists it. */
export interface BackgroundTaskView {
  id?: string;
  type?: string;
  description?: string;
  since?: string;
}

/**
 * `/background` in the fast lane while the worker runs: a stop button per task (its SDK task id; the fast lane's `f|`
 * prefix leaves 62 bytes). A task whose id would not fit gets no button.
 */
export function backgroundStopKeyboard(
  tasks: BackgroundTaskView[] | null | undefined
): InlineKeyboard | undefined {
  const rows: InlineButton[][] = [];
  (tasks ?? []).forEach((task, i) => {
    if (!task?.id || Buffer.byteLength(`f|bgs:${task.id}`) > CALLBACK_DATA_MAX) return;
    rows.push([{ text: `⏹ Зупинити ${i + 1}`, callback_data: callbackData('bgs', task.id) }]);
  });
  return rows.length ? { inline_keyboard: rows } : undefined;
}

/** A background task record of a stopped run (state/background/), offered for restoring. */
export interface BackgroundRecord {
  taskId?: string;
  taskType?: string;
  tool?: string | null;
  description?: string;
  command?: string | null;
  prompt?: string | null;
  subagentType?: string | null;
  purpose?: string | null;
  startedAt?: string;
  sessionId?: string | null;
}

/** Background tasks of the previous run offered for restoring: what each was, why and when it started. */
export function backgroundRestoreHtml(
  records: BackgroundRecord[],
  {
    picked = new Set<number>(),
    decision = null,
    timeZone,
  }: { picked?: Set<number>; decision?: 'restore' | 'none' | null; timeZone?: string } = {}
): string {
  const clip = (text: unknown, max: number) => {
    const value = String(text ?? '').trim();
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  };
  const heads: Record<string, string> = {
    null: '⏸ <b>Фонові задачі попереднього запуску не завершились</b> (воркер або сесія зупинились):',
    restore: '♻️ <b>Відновлюю фонові задачі</b> (позначені ✓):',
    none: '🚫 <b>Фонові задачі не відновлюю:</b>',
  };
  const head = heads[decision ?? 'null'];
  const items = records.map((record, i) => {
    const agent = record.taskType === 'local_agent' || Boolean(record.prompt && !record.command);
    const mark = decision === 'restore' ? (picked.has(i) ? '✓ ' : '✗ ') : '';
    const kind = agent
      ? `🤖 субагент${record.subagentType ? ` ${escapeHtml(record.subagentType)}` : ''}`
      : `💻 ${escapeHtml(record.tool ?? 'команда')}`;
    const lines = [
      `${mark}<b>${i + 1}.</b> ${kind} · ${escapeHtml(clip(record.description, 120))}`,
    ];
    if (record.command) lines.push(`<pre>${escapeHtml(clip(record.command, 400))}</pre>`);
    else if (record.prompt) lines.push(`Завдання: <i>${escapeHtml(clip(record.prompt, 300))}</i>`);
    if (record.purpose)
      lines.push(`Мета (твоє повідомлення): «${escapeHtml(clip(record.purpose, 300))}»`);
    if (record.startedAt) {
      const started = new Date(record.startedAt).toLocaleString('uk-UA', {
        ...(timeZone ? { timeZone } : {}),
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      lines.push(`Запущено: ${started}`);
    }
    return lines.join('\n');
  });
  const tail = decision ? '' : '\n\nВідновити? Позначай задачі кнопками або вибери все / нічого.';
  return `${head}\n\n${items.join('\n\n')}${tail}`;
}

/** Buttons of the restore offer: one toggle per task, then restore the picked ones, all, or none. */
export function backgroundRestoreKeyboard(
  id: string,
  records: BackgroundRecord[],
  picked: Set<number> = new Set()
): InlineKeyboard {
  const labelMax = 40;
  const rows: InlineButton[][] = records.map((record, i) => [
    {
      text: `${picked.has(i) ? '☑️' : '⬜'} ${i + 1}. ${String(record.description || record.command || 'задача').slice(0, labelMax)}`,
      callback_data: callbackData('bg', id, String(i)),
    },
  ]);
  if (picked.size)
    rows.push([
      {
        text: `✅ Відновити вибрані (${picked.size})`,
        callback_data: callbackData('bg', id, 'picked'),
      },
    ]);
  rows.push([
    { text: '♻️ Відновити всі', callback_data: callbackData('bg', id, 'all') },
    { text: '🚫 Жодної', callback_data: callbackData('bg', id, 'none') },
  ]);
  return { inline_keyboard: rows };
}

/** A city choice of `/timezone`. */
export interface TimeZoneChoice {
  label: string;
  timeZone: string;
  population?: number;
}

/** `/timezone` city buttons: "<place> · <IANA zone>" per choice. */
export function timeZoneKeyboard(id: string, choices: TimeZoneChoice[]): InlineKeyboard {
  return {
    inline_keyboard: choices.map((choice, i) => [
      {
        text: `${choice.label} · ${choice.timeZone}`.slice(0, BUTTON_TEXT_MAX),
        callback_data: callbackData('tz', id, String(i)),
      },
    ]),
  };
}

/**
 * `/timezone` city buttons with the zone itself in the callback data (`tz:z:<IANA zone>`): no state between the
 * question and the press (the fast lane's invocation may have ended by then).
 */
export function timeZoneZoneKeyboard(choices: TimeZoneChoice[]): InlineKeyboard {
  return {
    inline_keyboard: choices
      .filter((choice) => Buffer.byteLength(`f|tz:z:${choice.timeZone}`) <= CALLBACK_DATA_MAX)
      .map((choice) => [
        {
          text: `${choice.label} · ${choice.timeZone}`.slice(0, BUTTON_TEXT_MAX),
          callback_data: callbackData('tz', 'z', choice.timeZone),
        },
      ]),
  };
}

/** The button under a skip message: brings that date back (`series:<id>:unskip:YYYYMMDD`). */
export function unskipKeyboard(id: string, date: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [
        {
          text: '↩️ Повернути',
          callback_data: callbackData('series', id, 'unskip', date.replace(/-/g, '')),
        },
      ],
    ],
  };
}
