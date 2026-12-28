import { describe, expect, it } from 'vitest';
import { STEPS_PAGE, TURN_STEPS } from '../../../constants/turnSteps';
import { createTranslator } from '../../../test-utils';
import type { RichBlock, RichDetails } from '../../../types/richMessage';
import type { TurnStep, TurnStepsRecord } from '../../../types/turnSteps';
import { CALLBACK_DATA_MAX } from '../../telegram/TelegramFormat';
import { recordedInput, recordedOutput } from '../StepRecording';
import {
  detailsKeyboard,
  durationText,
  fitsPage,
  isTurnId,
  sizeOf,
  stepsDocument,
  stepsPage,
  turnStepsKey,
} from '../StepsView';

const TURN_ID = '0b9f3c1e-1111-4222-8333-444455556666';
const i18n = createTranslator();
const moment = (ms: number) => `M${ms}`;
const STATUS = '✅ Done in 5 s, steps: 2';
const PREFIX_BYTES = 2;

const step = (n: number, more: Partial<TurnStep> = {}): TurnStep => ({
  n,
  name: 'Bash',
  input: { command: `echo ${n}` },
  startedAt: n,
  ms: 1200,
  status: 'ok',
  output: `out ${n}`,
  ...more,
});
const record = (steps: TurnStep[], more: Partial<TurnStepsRecord> = {}): TurnStepsRecord => ({
  version: 1,
  turnId: TURN_ID,
  started: 1,
  updatedAt: 2,
  finished: true,
  steps,
  ...more,
});
const page = (value: TurnStepsRecord, asked: string = TURN_STEPS.OPEN) =>
  stepsPage(i18n, value, moment, STATUS, asked);
/** The one step's block of a one-step turn. */
const shown = (more: Partial<TurnStep>, turn: Partial<TurnStepsRecord> = {}): RichDetails => {
  const { blocks } = page(record([step(1, more)], turn));
  return blocks[2] as RichDetails;
};
const pre = (text: string, language?: string): RichBlock => ({
  type: 'pre',
  text,
  ...(language ? { language } : {}),
});
const line = (text: string): RichBlock => ({ type: 'paragraph', text });
const buttons = (value: ReturnType<typeof page>): string[][] =>
  value.keyboard.inline_keyboard.flat().map((b) => [b.text, String(b.callback_data)]);

describe('a step', () => {
  it('Bash: the description, the whole command, the timeout, the output', () => {
    const command = 'npm test &&\nnpm run lint';
    expect(
      shown({ input: { command, description: 'Run the checks', timeout: 600_000 }, ms: 65_000 })
    ).toEqual({
      type: 'details',
      summary: '1. Bash: npm test && · ✅ · 1m05s',
      blocks: [
        { type: 'paragraph', text: { type: 'italic', text: 'Run the checks' } },
        pre(command, 'bash'),
        line('timeout 10m'),
        pre('out 1'),
      ],
    });
  });

  it("Bash: the default timeout, the worker's own one, a background command", () => {
    const input = { command: 'ls' };
    expect(shown({ input }).blocks[1]).toEqual(line('timeout 2m (default)'));
    expect(shown({ input }, { bashTimeoutMs: 300_000 }).blocks[1]).toEqual(
      line('timeout 5m (default)')
    );
    const background = { ...input, run_in_background: true };
    expect(shown({ input: background }).blocks[1]).toEqual(line('in the background'));
    expect(shown({ input: { ...background, timeout: 60_000 } }).blocks[1]).toEqual(
      line('timeout 1m · in the background')
    );
  });

  it('Edit: the file, the lines removed and added', () => {
    const input = { file_path: '/repo/a.ts', old_string: 'a\nb', new_string: 'c' };
    expect(shown({ name: 'Edit', input }).blocks).toEqual([
      { type: 'paragraph', text: { type: 'code', text: '/repo/a.ts' } },
      pre('- a\n- b\n+ c', 'diff'),
      pre('out 1'),
    ]);
    const { file_path } = input;
    const edits = [{ old_string: 'a', new_string: '' }, { new_string: 'b' }, null];
    expect(shown({ name: 'MultiEdit', input: { file_path, edits } }).blocks[1]).toEqual(
      pre('- a\n+ b', 'diff')
    );
  });

  it('Write, Read, Agent, anything else', () => {
    const file_path = '/repo/a.ts';
    expect(shown({ name: 'Write', input: { file_path, content: 'x' } }).blocks[1]).toEqual(
      pre('x')
    );
    expect(shown({ name: 'Read', input: { file_path, offset: 10 } }).blocks[0]).toEqual(
      pre('file_path: /repo/a.ts\noffset: 10')
    );
    const agent = { description: 'Look', subagent_type: 'Explore', prompt: 'Find\nit' };
    expect(shown({ name: 'Agent', input: agent }).blocks).toEqual([
      line('Explore · Look'),
      pre('Find\nit'),
      pre('out 1'),
    ]);
    expect(shown({ name: 'WebFetch', input: { url: 'https://a.b' } }).blocks[0]).toEqual(
      pre('{\n  "url": "https://a.b"\n}', 'json')
    );
    // A clipped input (utils/turns/StepRecording): whatever is left of it
    expect(shown({ input: { input: '{"command":…' } }).blocks[0]).toMatchObject({
      language: 'json',
    });
    expect(shown({ name: 'ExitPlanMode', input: {} }).blocks).toEqual([pre('out 1')]);
  });

  it('an error, no output, an output not kept, no result yet, a turn ended before it', () => {
    const last = (more: Partial<TurnStep>, turn = {}) => shown(more, turn).blocks.at(-1);
    expect(shown({ status: 'error', ms: 400 }).summary).toBe('1. Bash: echo 1 · ❌ · 0.4s');
    expect(last({ output: ' \n' })).toEqual(line('No output'));
    expect(last({ output: null, outputDropped: true })).toEqual(
      line(i18n.t('steps.outputDropped'))
    );
    const running = { status: 'running', ms: null, output: null } as const;
    expect(shown(running, { finished: false }).summary).toBe('1. Bash: echo 1 · ⏳');
    expect(last(running, { finished: false })).toEqual(line(i18n.t('steps.running')));
    expect(shown(running).summary).toBe('1. Bash: echo 1 · ⏹');
    expect(last(running)).toEqual(line(i18n.t('steps.noResult')));
  });
});

describe('stepsPage', () => {
  it('one page: the status line, the header, the steps in order, "✖️ Hide"', () => {
    const value = page(record([step(1), step(2)]));
    expect(value.blocks.slice(0, 2)).toEqual([
      line(STATUS),
      line('🔍 Turn of M1 · steps 1–2 of 2'),
    ]);
    expect(value.blocks).toHaveLength(4);
    expect(buttons(value)).toEqual([['✖️ Hide', `steps:${TURN_ID}:hide`]]);
    expect(page(record([step(1)], { finished: false })).blocks[1]).toEqual(
      line('🔍 Turn of M1 · step 1 of 1')
    );
  });

  it('the buttons of the first, a middle and the last page; the way to the last one follows the newest steps', () => {
    const steps = Array.from({ length: 9 }, (_, i) =>
      step(i + 1, { output: 'o'.repeat(STEPS_PAGE.TEXT_MAX_CHARS) })
    );
    const names = (asked: string) =>
      buttons(page(record(steps), asked)).map(([text, data]) => [text, data.split(':').at(-1)]);
    const hide = ['✖️ Hide', 'hide'];
    expect(names('0')).toEqual([hide, ['▶️', '1']]);
    expect(names('1')).toEqual([['◀️', '0'], hide, ['▶️', '2']]);
    const last = names(TURN_STEPS.OPEN);
    expect(last).toEqual([['◀️', expect.any(String)], hide]);
    expect(names(String(last[0][1])).at(-1)).toEqual(['▶️', TURN_STEPS.OPEN]);
  });

  it('the longest step there can be fits one page, below the "Show More" of Telegram\'s apps', () => {
    const FOLD_CHARS = 7_350;
    const long = 'x'.repeat(50_000);
    const lines = 'y\n'.repeat(25_000);
    const options = { secrets: [], cutLine: (count: number) => i18n.t('steps.cut', { count }) };
    const inputs: [string, Record<string, unknown>][] = [
      ['Bash', { command: long, description: long, timeout: 600_000 }],
      ['Edit', { file_path: long, old_string: lines, new_string: lines }],
      ['Agent', { prompt: long, description: long, subagent_type: long }],
      ['mcp__other__tool', { a: lines, b: Array.from({ length: 200 }, () => 'z') }],
    ];
    for (const [name, input] of inputs) {
      const longest = step(1, {
        name,
        input: recordedInput(input, options),
        output: recordedOutput(long, options),
      });
      const { blocks } = page(record([longest]));
      const sizes = blocks.map(sizeOf);
      expect(fitsPage(sizeOf(blocks[2]))).toBe(true);
      expect(sizes.reduce((sum, { chars }) => sum + chars, 0)).toBeLessThan(FOLD_CHARS);
    }
  });

  it('while the turn runs: "📌" holds the newest page, "▶️" follows the newest steps again', () => {
    const steps = Array.from({ length: 2 }, (_, i) => step(i + 1));
    const long = Array.from({ length: 9 }, (_, i) =>
      step(i + 1, { output: 'o'.repeat(STEPS_PAGE.TEXT_MAX_CHARS) })
    );
    const shown = (value: TurnStep[], asked: string, finished = false) => {
      const result = page(record(value, { finished }), asked);
      const [, { text }] = result.blocks as { text: string }[];
      return [
        buttons(result).map(([name, data]) => `${name} ${data.split(':').at(-1)}`),
        text.endsWith(' · 📌'),
      ];
    };
    expect(shown(steps, TURN_STEPS.OPEN)).toEqual([['✖️ Hide hide', '📌 0'], false]);
    expect(shown(steps, '0')).toEqual([['✖️ Hide hide', '▶️ new'], true]);
    // The next pages have begun: the held one stays
    expect(shown(long, '0')).toEqual([['✖️ Hide hide', '▶️ 1'], true]);
    expect(shown(steps, '0', true)).toEqual([['✖️ Hide hide'], false]);
  });

  it('a page keeps its steps when more are added', () => {
    const steps = Array.from({ length: 300 }, (_, i) => step(i + 1));
    expect(page(record(steps.slice(0, 200)), '0').blocks.slice(2)).toEqual(
      page(record(steps), '0').blocks.slice(2)
    );
  });

  it('steps dropped from a huge turn: the numbers stay', () => {
    expect(page(record([step(41), step(42)])).blocks[1]).toEqual(
      line('🔍 Turn of M1 · steps 41–42 of 42')
    );
  });
});

describe('stepsDocument', () => {
  it('the whole turn as text', () => {
    const { text, caption } = stepsDocument(i18n, record([step(1), step(2)]), moment);
    expect(caption).toBe('🔍 Turn of M1 · steps: 2');
    expect(text).toContain(
      '1. Bash: echo 1 · ✅ · 1.2s\n\necho 1\n\ntimeout 2m (default)\n\nout 1'
    );
    expect(text).toContain('2. Bash: echo 2');
  });
});

describe('the buttons and the key', () => {
  it("every callback fits Telegram's limit with the fast lane's prefix", () => {
    const [[button]] = detailsKeyboard(i18n, TURN_ID).inline_keyboard;
    expect(button).toEqual({ text: '🔍 Details', callback_data: `steps:${TURN_ID}:new` });
    expect(`steps:${TURN_ID}:${TURN_STEPS.HIDE}`.length + PREFIX_BYTES).toBeLessThanOrEqual(
      CALLBACK_DATA_MAX
    );
  });

  it('only a plain id becomes a key', () => {
    expect(turnStepsKey(TURN_ID)).toBe(`inbox/turn-steps/${TURN_ID}.json`);
    expect(isTurnId(TURN_ID)).toBe(true);
    for (const id of [
      '',
      '../state/meta',
      'a/b',
      'ABCDEFGH',
      'x'.repeat(41),
      undefined,
      `${TURN_ID}\n`,
    ])
      expect(isTurnId(id)).toBe(false);
  });
});

describe('durationText', () => {
  it.each([
    [0, '0s'],
    [40, '0s'],
    [400, '0.4s'],
    [9_970, '10s'],
    [12_400, '12s'],
    [59_700, '1m'],
    [120_000, '2m'],
    [65_000, '1m05s'],
    [3_900_000, '1h05m'],
  ])('%i ms: %s', (ms, text) => {
    expect(durationText(ms)).toBe(text);
  });
});
