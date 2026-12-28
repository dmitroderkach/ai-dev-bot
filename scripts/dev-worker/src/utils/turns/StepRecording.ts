/**
 * What a turn's record keeps of a step (docs/DEV_WORKER.md, "Step details"): texts with their secrets masked, then
 * clipped, and the whole record within its size. Masking always comes first: a clip never leaves half a secret behind.
 */
import { TURN_STEPS } from '../../constants/turnSteps';
import type { TurnStep, TurnStepsRecord } from '../../types/turnSteps';
import { isSecretField, maskSecrets } from '../secrets/SecretMask';
import { REDACTED } from '../workflows/ScrubSecrets';
import { cutText, wellFormed } from '../telegram/TextClip';

/** The line in place of a cut middle (`count`: the characters cut), in the chat language. */
export type CutLine = (count: number) => string;

/** How texts are recorded: the process's own secret values and the cut line. */
export interface RecordingOptions {
  secrets: readonly string[];
  cutLine: CutLine;
}

/** Terminal colours and cursor moves, and the control characters Telegram refuses (tab and line end stay). */
const TERMINAL_CODES =
  // eslint-disable-next-line no-control-regex
  /\u001b(?:\[[0-?]{0,32}[ -/]{0,8}[@-~]|\][^\u0007\u001b]{0,1000}(?:\u0007|\u001b\\)|[@-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const MAX_DEPTH = 6;
const MAX_ITEMS = 200;
const FIELD_NAME_MAX = 100;
/** JSON of a clipped input this many times over its texts' budget (many tiny fields): kept as one clipped text. */
const INPUT_JSON_FACTOR = 2.5;
/** The share of a clipped input text kept from its start (the rest from its end). */
const INPUT_HEAD_SHARE = 0.75;

const plainText = (text: string): string =>
  text.replace(TERMINAL_CODES, '').replace(/\r\n?/g, '\n').replace(CONTROL_CHARACTERS, '');

/** A masked text: whole, or the start and the end of one too long to read whole (`cut`: the characters between). */
interface MaskedText {
  head: string;
  tail: string;
  cut: number;
}

const whole = (text: string): MaskedText => ({ head: text, tail: '', cut: 0 });

/** `text` without terminal codes and secrets. A very long one: only its start and its end, away from the cut. */
function masked(text: string, secrets: readonly string[]): MaskedText {
  const clean = (part: string): string => maskSecrets(plainText(part), secrets);
  if (text.length <= TURN_STEPS.RAW_MAX_CHARS) return whole(clean(text));
  const half = TURN_STEPS.RAW_MAX_CHARS / 2;
  // Next to the cut may stand half a secret nothing recognizes any more: dropped after the masking
  const head = clean(text.slice(0, half));
  const tail = clean(text.slice(-half));
  return {
    head: head.slice(0, Math.max(0, head.length - TURN_STEPS.RAW_EDGE_CHARS)),
    tail: tail.slice(TURN_STEPS.RAW_EDGE_CHARS),
    cut: text.length - TURN_STEPS.RAW_MAX_CHARS + 2 * TURN_STEPS.RAW_EDGE_CHARS,
  };
}

/** At most `headMax` characters of the start and `tailMax` of the end, the cut line between them. */
function clipMasked(
  { head, tail, cut }: MaskedText,
  headMax: number,
  tailMax: number,
  cutLine: CutLine
): string {
  if (!cut && head.length <= headMax + tailMax) return wellFormed(head);
  const end = cut ? tail : head;
  const start = head.slice(0, headMax);
  const rest = tailMax ? end.slice(-tailMax) : '';
  const omitted = cut + head.length + tail.length - start.length - rest.length;
  return `${wellFormed(start)}\n${cutLine(omitted)}\n${wellFormed(rest)}`.trimEnd();
}

/** A text already masked, clipped in its middle. */
export function clipMiddle(
  text: string,
  headMax: number,
  tailMax: number,
  cutLine: CutLine
): string {
  return clipMasked(whole(text), headMax, tailMax, cutLine);
}

/** A text of a tool's output as recorded. */
export function recordedOutput(text: string, { secrets, cutLine }: RecordingOptions): string {
  return clipMasked(
    masked(text, secrets),
    TURN_STEPS.OUTPUT_HEAD_CHARS,
    TURN_STEPS.OUTPUT_TAIL_CHARS,
    cutLine
  );
}

/** The text of a tool_result's content: a string, or its blocks (text as it is, anything else by its type). */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: { type?: string; text?: string } | null) =>
      block?.type === 'text' ? String(block.text ?? '') : `[${block?.type ?? 'unknown'}]`
    )
    .join('\n');
}

/** What mapTexts does with each text (`name`: the field it stands in) and with each field's name. */
interface TextChange {
  text: (text: string, name: string) => string;
  field?: (name: string) => string;
}

/** `value` with `change` applied to every text in it, in order; depth, lists and names bounded. */
function mapTexts(value: unknown, change: TextChange, name = '', depth = 0): unknown {
  if (typeof value === 'string') return change.text(value, name);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '…';
  if (Array.isArray(value))
    return value.slice(0, MAX_ITEMS).map((item) => mapTexts(item, change, name, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, MAX_ITEMS)
      .map(([key, item]) => [change.field?.(key) ?? key, mapTexts(item, change, key, depth + 1)])
  );
}

/** The longest a text may stay so that all of them together fit `budget`: short ones whole, the long ones share. */
function sharedLimit(lengths: readonly number[], budget: number): number {
  let left = budget;
  const sorted = [...lengths].sort((a, b) => a - b);
  for (const [index, length] of sorted.entries()) {
    const share = Math.floor(left / (sorted.length - index));
    if (length > share) return share;
    left -= length;
  }
  return Infinity;
}

/** `input` with its texts (`parts`, in order, already masked) clipped so that together they fit `budget`. */
function fitParts(
  input: Record<string, unknown>,
  parts: readonly MaskedText[],
  budget: number,
  { cutLine, field }: { cutLine: CutLine; field?: TextChange['field'] }
): Record<string, unknown> {
  const limit = sharedLimit(
    parts.map(({ head, tail }) => head.length + tail.length),
    budget
  );
  const headMax = limit === Infinity ? budget : Math.ceil(limit * INPUT_HEAD_SHARE);
  const tailMax = limit === Infinity ? budget : limit - headMax;
  let index = 0;
  const text = (): string => clipMasked(parts[index++], headMax, tailMax, cutLine);
  const fitted = mapTexts(input, { text, field }) as Record<string, unknown>;
  const json = JSON.stringify(fitted);
  return json.length <= budget * INPUT_JSON_FACTOR
    ? fitted
    : { input: clipMiddle(json, budget, 0, cutLine) };
}

/** Every text of `input`, in mapTexts' order. */
function textsOf(input: unknown, read: (text: string, name: string) => MaskedText): MaskedText[] {
  const parts: MaskedText[] = [];
  mapTexts(input, {
    text: (text, name) => {
      parts.push(read(text, name));
      return '';
    },
  });
  return parts;
}

/** A tool's input as recorded: every text masked (a field named like a secret as a whole), then clipped. */
export function recordedInput(
  input: Record<string, unknown>,
  { secrets, cutLine }: RecordingOptions
): Record<string, unknown> {
  const parts = textsOf(input, (text, name) =>
    isSecretField(name, text) ? whole(REDACTED) : masked(text, secrets)
  );
  return fitParts(input, parts, TURN_STEPS.INPUT_MAX_CHARS, {
    cutLine,
    field: (name) => maskSecrets(name, secrets).slice(0, FIELD_NAME_MAX),
  });
}

/** A recorded input cut further. */
const reducedInput = (input: Record<string, unknown>, cutLine: CutLine): Record<string, unknown> =>
  fitParts(input, textsOf(input, whole), TURN_STEPS.INPUT_REDUCED_CHARS, { cutLine });

/** The bytes of a step in the record's JSON. */
export const stepBytes = (step: TurnStep): number => Buffer.byteLength(JSON.stringify(step)) + 1;

/**
 * The steps within `maxBytes` (changed in place), the oldest giving way first: their output (the page says so), then
 * most of their input, then the steps themselves. A step still running keeps what it has. Returns their bytes.
 */
export function fitSteps(steps: TurnStep[], maxBytes: number, cutLine: CutLine): number {
  let total = steps.reduce((sum, step) => sum + stepBytes(step), 0);
  const reduce = (change: (step: TurnStep) => void): void => {
    for (const step of steps) {
      if (total <= maxBytes) return;
      if (step.status === 'running') continue;
      total -= stepBytes(step);
      change(step);
      total += stepBytes(step);
    }
  };
  reduce((step) => {
    if (step.output === null) return;
    step.output = null;
    step.outputDropped = true;
  });
  reduce((step) => {
    step.input = reducedInput(step.input, cutLine);
  });
  while (total > maxBytes && steps.length > 1) total -= stepBytes(steps.shift() as TurnStep);
  return total;
}

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/** A step read back; fields of another version that make no sense fall back. */
function parseStep(value: unknown, index: number): TurnStep | null {
  if (!isRecordObject(value)) return null;
  return {
    n: numberOr(value.n, index + 1),
    name: cutText(String(value.name ?? '?'), FIELD_NAME_MAX),
    input: isRecordObject(value.input) ? value.input : {},
    startedAt: numberOr(value.startedAt, 0),
    ms: typeof value.ms === 'number' ? value.ms : null,
    status: value.status === 'ok' || value.status === 'error' ? value.status : 'running',
    output: typeof value.output === 'string' ? value.output : null,
    ...(value.outputDropped === true ? { outputDropped: true } : {}),
  };
}

/** A record read back from the bucket (this version's or another's), or null when it holds no steps to show. */
export function parseTurnSteps(value: unknown): TurnStepsRecord | null {
  if (!isRecordObject(value) || !Array.isArray(value.steps)) return null;
  const steps = value.steps.map(parseStep).filter((step) => step !== null);
  if (!steps.length) return null;
  const started = numberOr(value.started, steps[0].startedAt);
  return {
    version: numberOr(value.version, TURN_STEPS.VERSION),
    turnId: String(value.turnId ?? ''),
    started,
    updatedAt: numberOr(value.updatedAt, started),
    finished: value.finished === true,
    ...(typeof value.statusLine === 'string' && value.statusLine.trim()
      ? { statusLine: value.statusLine }
      : {}),
    ...(typeof value.bashTimeoutMs === 'number' ? { bashTimeoutMs: value.bashTimeoutMs } : {}),
    steps,
  };
}
