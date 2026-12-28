/**
 * The step details of a turn as the chat shows them (docs/DEV_WORKER.md, "Step details"): the turn's status line and one
 * collapsed `details` block per step, in pages within Telegram's limits, or the same as plain text. Pure: the record's
 * texts are untrusted and go into blocks as they are (no markup is parsed in them).
 */
import { STEPS_PAGE, TURN_STEPS } from '../../constants/turnSteps';
import type { Translator } from '../../i18n/Translator';
import type { RichBlock, RichText } from '../../types/richMessage';
import type { InlineButton, InlineKeyboard } from '../../types/telegram';
import type { TurnStep, TurnStepsRecord } from '../../types/turnSteps';
import { describeTool } from '../claude/ToolText';
import { callbackData } from '../telegram/TelegramFormat';
import { clipText } from '../telegram/TextClip';
import { clipMiddle } from './StepRecording';

/** A moment of the turn in the owner's zone: "14:32" (with the date on another day). */
export type MomentText = (ms: number) => string;

/** A page of a turn's steps: the rich message's blocks and its buttons, without a lane's prefix. */
export interface StepsPage {
  blocks: RichBlock[];
  keyboard: InlineKeyboard;
}

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
/** A shorter time is shown with tenths of a second. */
const TENTHS_BELOW_SECONDS = 10;
const TEXT_HEAD_SHARE = 0.7;
const JSON_INDENT = 2;

const TURN_ID = /^[a-z0-9-]{8,40}$/;
const PAGE_VALUE = /^\d{1,4}$/;

/** A turn id that may become a part of an object's key (it comes from a button's data). */
export const isTurnId = (id: unknown): id is string => typeof id === 'string' && TURN_ID.test(id);

/** The object of a turn's record. */
export const turnStepsKey = (turnId: string): string => `${TURN_STEPS.KEY_PREFIX}${turnId}.json`;

/** The callback data of a button: TURN_STEPS.OPEN, HIDE or a page's index. */
const stepsCallback = (turnId: string, what: string | number): string =>
  callbackData(TURN_STEPS.CALLBACK, turnId, what);

/** "🔍 Details" of a turn, without a lane's prefix. */
export function detailsKeyboard(i18n: Translator, turnId: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: i18n.t('steps.button'), callback_data: stepsCallback(turnId, TURN_STEPS.OPEN) }],
    ],
  };
}

/** "0.4s", "12s", "2m", "1m05s", "1h05m". */
export function durationText(ms: number): string {
  const exact = Math.max(0, ms) / MS_PER_SECOND;
  if (exact < TENTHS_BELOW_SECONDS) return `${Number(exact.toFixed(1))}s`;
  const seconds = Math.round(exact);
  const two = (value: number): string => String(value).padStart(2, '0');
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  if (!minutes) return `${seconds}s`;
  if (minutes >= MINUTES_PER_HOUR)
    return `${Math.floor(minutes / MINUTES_PER_HOUR)}h${two(minutes % MINUTES_PER_HOUR)}m`;
  const rest = seconds % SECONDS_PER_MINUTE;
  return rest ? `${minutes}m${two(rest)}s` : `${minutes}m`;
}

/** What a step's block says beyond the step itself (a turn's record has it). */
export interface StepsContext {
  /** Nothing more comes: a step without a result gets none. */
  finished: boolean;
  /** The timeout of a Bash command that names none (default: TURN_STEPS.BASH_TIMEOUT_MS). */
  bashTimeoutMs?: number;
  /** The line of a step that gets no result (default: the turn ended before it). */
  noResult?: string;
}

/** The blocks of steps. */
export class StepBlocks {
  constructor(
    private readonly i18n: Translator,
    private readonly context: StepsContext
  ) {}

  /** "3. Bash: npm test · ✅ · 12s" with the step inside, closed. */
  public details(step: TurnStep): RichBlock {
    const running = step.status === 'running';
    const icon = running
      ? this.context.finished
        ? '⏹'
        : '⏳'
      : step.status === 'ok'
        ? '✅'
        : '❌';
    const title = clipText(describeTool(step.name, step.input), STEPS_PAGE.LINE_MAX_CHARS);
    const time = step.ms === null ? '' : ` · ${durationText(step.ms)}`;
    return {
      type: 'details',
      summary: `${step.n}. ${title} · ${icon}${time}`,
      blocks: [...this.input(step), ...this.output(step)],
    };
  }

  private output(step: TurnStep): RichBlock[] {
    if (step.output?.trim()) return this.code(step.output);
    if (step.outputDropped) return this.line(this.i18n.t('steps.outputDropped'));
    if (step.status !== 'running') return this.line(this.i18n.t('steps.noOutput'));
    if (!this.context.finished) return this.line(this.i18n.t('steps.running'));
    return this.line(this.context.noResult ?? this.i18n.t('steps.noResult'));
  }

  private input({ name, input }: TurnStep): RichBlock[] {
    if (name === 'Bash' && typeof input.command === 'string') return this.bash(input);
    if ((name === 'Edit' || name === 'MultiEdit') && typeof input.file_path === 'string')
      return this.edit(input);
    if (name === 'Write' && typeof input.file_path === 'string')
      return [...this.path(input.file_path), ...this.code(input.content)];
    if ((name === 'Agent' || name === 'Task') && typeof input.prompt === 'string')
      return this.agent(input);
    const fields = Object.entries(input);
    if (!fields.length) return [];
    if (['Read', 'Grep', 'Glob'].includes(name))
      return this.code(
        fields
          .map(
            ([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`
          )
          .join('\n')
      );
    return this.code(JSON.stringify(input, null, JSON_INDENT), 'json');
  }

  private bash(input: Record<string, unknown>): RichBlock[] {
    const background = input.run_in_background === true;
    const own = Number(input.timeout);
    const notes: string[] = [];
    if (own > 0) notes.push(this.i18n.t('steps.timeout', { time: durationText(own) }));
    // The default is that of a command Claude waits for
    else if (!background)
      notes.push(
        this.i18n.t('steps.timeoutDefault', {
          time: durationText(this.context.bashTimeoutMs ?? TURN_STEPS.BASH_TIMEOUT_MS),
        })
      );
    if (background) notes.push(this.i18n.t('steps.background'));
    return [
      ...this.description(input.description),
      ...this.code(input.command, 'bash'),
      ...this.line(notes.join(' · ')),
    ];
  }

  private edit(input: Record<string, unknown>): RichBlock[] {
    const edits = (Array.isArray(input.edits) ? input.edits : [input]) as Record<string, unknown>[];
    const marked = (text: unknown, mark: string): string[] =>
      typeof text === 'string' && text ? text.split('\n').map((line) => `${mark} ${line}`) : [];
    const lines = edits.flatMap((edit) => [
      ...marked(edit?.old_string, '-'),
      ...marked(edit?.new_string, '+'),
    ]);
    return [...this.path(input.file_path), ...this.code(lines.join('\n'), 'diff')];
  }

  private agent(input: Record<string, unknown>): RichBlock[] {
    const parts = [input.subagent_type, input.description].filter(
      (part) => typeof part === 'string' && part
    );
    if (input.run_in_background === true) parts.push(this.i18n.t('steps.background'));
    return [...this.line(parts.join(' · ')), ...this.code(input.prompt)];
  }

  private path(path: unknown): RichBlock[] {
    const text = clipText(path, STEPS_PAGE.LINE_MAX_CHARS);
    return text ? [{ type: 'paragraph', text: { type: 'code', text } }] : [];
  }

  private description(value: unknown): RichBlock[] {
    const text = typeof value === 'string' ? clipText(value, STEPS_PAGE.LINE_MAX_CHARS) : '';
    return text ? [{ type: 'paragraph', text: { type: 'italic', text } }] : [];
  }

  private line(value: string): RichBlock[] {
    const text = clipText(value, STEPS_PAGE.LINE_MAX_CHARS);
    return text ? [{ type: 'paragraph', text }] : [];
  }

  /** A text as it is (Telegram takes no empty block). */
  private code(value: unknown, language?: string): RichBlock[] {
    if (typeof value !== 'string' || !value.trim()) return [];
    const max = STEPS_PAGE.TEXT_MAX_CHARS;
    const head = Math.floor(max * TEXT_HEAD_SHARE);
    const text = clipMiddle(value, head, max - head, (count) =>
      this.i18n.t('steps.cut', { count })
    );
    return [{ type: 'pre', text, ...(language ? { language } : {}) }];
  }
}

const richTextOf = (text: RichText): string =>
  typeof text === 'string'
    ? text
    : Array.isArray(text)
      ? text.map(richTextOf).join('')
      : richTextOf(text.text);

/** The blocks' text, without their formatting. */
function plainTextOf(blocks: readonly RichBlock[]): string {
  return blocks
    .map((block) =>
      block.type === 'details'
        ? `${richTextOf(block.summary)}\n\n${plainTextOf(block.blocks)}`
        : richTextOf(block.text)
    )
    .join('\n\n');
}

/** What a block takes of Telegram's limits: characters and blocks, the nested ones included. */
export interface RichSize {
  chars: number;
  blocks: number;
}

export function sizeOf(block: RichBlock): RichSize {
  if (block.type !== 'details') return { chars: richTextOf(block.text).length, blocks: 1 };
  const inside = block.blocks.map(sizeOf);
  return {
    chars: richTextOf(block.summary).length + inside.reduce((sum, { chars }) => sum + chars, 0),
    blocks: 1 + inside.reduce((sum, { blocks }) => sum + blocks, 0),
  };
}

/** Whether so much fits one rich message (STEPS_PAGE). */
export const fitsPage = ({ chars, blocks }: RichSize): boolean =>
  chars <= STEPS_PAGE.MAX_CHARS && blocks <= STEPS_PAGE.MAX_BLOCKS;

/** The steps in pages, in order: as many whole steps on each as fit (a page's steps stay when more are added). */
function pagesOf(details: readonly RichBlock[]): { from: number; to: number }[] {
  const pages: { from: number; to: number }[] = [];
  let chars = 0;
  let blocks = 0;
  for (const [index, block] of details.entries()) {
    const size = sizeOf(block);
    const page = pages.at(-1);
    chars += size.chars;
    blocks += size.blocks;
    if (page && fitsPage({ chars, blocks })) page.to = index;
    else {
      pages.push({ from: index, to: index });
      ({ chars, blocks } = size);
    }
  }
  return pages;
}

const totalOf = (record: TurnStepsRecord): number => record.steps.at(-1)?.n ?? 0;

/**
 * Page `asked` (an index: held there; anything else: the newest steps, followed) of a turn's record, under the turn's
 * `statusLine`. Telegram does not tell a bot that a block was opened, so while the turn runs "📌" holds the page for
 * reading: it asks for the shown one by its index. "▶️" to the last page follows the newest steps again.
 */
export function stepsPage(
  i18n: Translator,
  record: TurnStepsRecord,
  moment: MomentText,
  statusLine: string,
  asked: string
): StepsPage {
  const view = new StepBlocks(i18n, record);
  const details = record.steps.map((step) => view.details(step));
  const pages = pagesOf(details);
  const last = pages.length - 1;
  // An index past the end (an older button) is no page to hold
  const held = PAGE_VALUE.test(asked) && Number(asked) <= last;
  const current = held ? Number(asked) : last;
  const { from, to } = pages[current];
  const place = {
    time: moment(record.started),
    from: record.steps[from].n,
    total: totalOf(record),
  };
  const header =
    from === to
      ? i18n.t('steps.headerOne', place)
      : i18n.t('steps.header', { ...place, to: record.steps[to].n });
  const button = (text: string, what: string | number): InlineButton => ({
    text,
    callback_data: stepsCallback(record.turnId, what),
  });
  const buttons = [
    ...(current > 0 ? [button('◀️', current - 1)] : []),
    button(i18n.t('steps.hide'), TURN_STEPS.HIDE),
    ...(!held && !record.finished ? [button('📌', current)] : []),
    // The newest page stays the newest as steps are added
    ...(current < last || (held && !record.finished)
      ? [button('▶️', current + 1 < last ? current + 1 : TURN_STEPS.OPEN)]
      : []),
  ];
  return {
    blocks: [
      { type: 'paragraph', text: statusLine },
      { type: 'paragraph', text: `${header}${held && !record.finished ? ' · 📌' : ''}` },
      ...details.slice(from, to + 1),
    ],
    keyboard: { inline_keyboard: [buttons] },
  };
}

/** The whole turn as a plain text (a document, when Telegram refuses the rich message), and its caption. */
export function stepsDocument(
  i18n: Translator,
  record: TurnStepsRecord,
  moment: MomentText
): { text: string; caption: string } {
  const view = new StepBlocks(i18n, record);
  const caption = i18n.t('steps.document', {
    time: moment(record.started),
    total: totalOf(record),
  });
  const steps = record.steps.map((step) => plainTextOf([view.details(step)]));
  return { text: `${[caption, ...steps].join('\n\n────────\n\n')}\n`, caption };
}
