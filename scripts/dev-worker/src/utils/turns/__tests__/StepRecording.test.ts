import { describe, expect, it } from 'vitest';
import { TURN_STEPS } from '../../../constants/turnSteps';
import type { TurnStep } from '../../../types/turnSteps';
import { wellFormed } from '../../telegram/TextClip';
import { REDACTED } from '../../workflows/ScrubSecrets';
import {
  clipMiddle,
  fitSteps,
  parseTurnSteps,
  recordedInput,
  recordedOutput,
  resultText,
  stepBytes,
} from '../StepRecording';

const cutLine = (count: number): string => `<${count} cut>`;
const OWN_SECRET = 'the-worker-own-secret-value';
const options = { secrets: [OWN_SECRET], cutLine };
const { INPUT_MAX_CHARS, OUTPUT_HEAD_CHARS, OUTPUT_TAIL_CHARS, RAW_MAX_CHARS } = TURN_STEPS;
const OUTPUT_MAX = OUTPUT_HEAD_CHARS + OUTPUT_TAIL_CHARS;
/** Put together so that no scanner takes this file for a leak. */
const TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const TOKEN_START = TOKEN.slice(0, 8);

const step = (n: number, output: string | null, more: Partial<TurnStep> = {}): TurnStep => ({
  n,
  name: 'Bash',
  input: { command: `echo ${n}` },
  startedAt: n,
  ms: 1,
  status: 'ok',
  output,
  ...more,
});

describe('recordedOutput', () => {
  it('a short output as it is, without terminal codes and control characters', () => {
    expect(recordedOutput('ok\n\tdone', options)).toBe('ok\n\tdone');
    expect(recordedOutput('\u001b[1;32mPASS\u001b[0m a\r\nb\u0000c\u0007', options)).toBe(
      'PASS a\nbc'
    );
  });

  it('a long one: its start and its end, with the number of characters between', () => {
    const text = `${'s'.repeat(OUTPUT_HEAD_CHARS)}${'m'.repeat(7)}${'e'.repeat(OUTPUT_TAIL_CHARS)}`;
    expect(recordedOutput(text, options)).toBe(
      `${'s'.repeat(OUTPUT_HEAD_CHARS)}\n<7 cut>\n${'e'.repeat(OUTPUT_TAIL_CHARS)}`
    );
  });

  it("masks the worker's own secrets and known shapes, also split by a terminal code", () => {
    expect(recordedOutput(`${OWN_SECRET} ${TOKEN}`, options)).toBe(`${REDACTED} ${REDACTED}`);
    const split = `${TOKEN.slice(0, 6)}\u001b[0m${TOKEN.slice(6)}`;
    expect(recordedOutput(split, options)).toBe(REDACTED);
  });

  it('a secret on the clip is never shown in part', () => {
    for (let shift = 0; shift <= TOKEN.length; shift += 4) {
      const head = 's '.repeat(OUTPUT_HEAD_CHARS / 2).slice(shift);
      const tail = ' e'.repeat(OUTPUT_TAIL_CHARS / 2).slice(shift);
      const text = `${head}${TOKEN}${'m '.repeat(500)}${TOKEN}${tail}`;
      expect(recordedOutput(text, options)).not.toContain(TOKEN_START);
    }
  });

  it('a secret cut where a huge text is cut before the masking is not shown either', () => {
    const half = RAW_MAX_CHARS / 2;
    for (const kept of [6, 12, 30]) {
      // The rest of the start is one long secret, so that its masked end would reach the shown part
      const filler = `TOKEN=${'x1'.repeat(half)}`.slice(0, half - kept - 1);
      const text = `${filler} ${TOKEN}${'m'.repeat(RAW_MAX_CHARS)}${TOKEN} ${'y'.repeat(half - kept - 1)}`;
      const shown = recordedOutput(text, options);
      expect(shown).not.toContain(TOKEN.slice(0, kept));
      expect(shown).not.toContain(TOKEN.slice(-kept));
      expect(shown.length).toBeLessThanOrEqual(OUTPUT_MAX + 20);
    }
  });

  it('a huge plain text keeps its start and its end and counts the rest', () => {
    const text = `first ${'m '.repeat(RAW_MAX_CHARS)}last`;
    const shown = recordedOutput(text, options);
    expect(shown.startsWith('first ')).toBe(true);
    expect(shown.endsWith(' last')).toBe(true);
    expect(shown).toContain(`<${text.length - OUTPUT_MAX} cut>`);
  });

  it('never half a character at the clip', () => {
    const shown = recordedOutput(`s${'🚀'.repeat(OUTPUT_MAX)}`, options);
    expect(shown).toBe(wellFormed(shown));
  });
});

describe('resultText', () => {
  it('a string, text blocks, other blocks by their type, nothing', () => {
    expect(resultText('plain')).toBe('plain');
    expect(resultText([{ type: 'text', text: 'a' }, { type: 'image', source: {} }, null])).toBe(
      'a\n[image]\n[unknown]'
    );
    expect(resultText(undefined)).toBe('');
    expect(resultText({ a: 1 })).toBe('');
  });
});

describe('recordedInput', () => {
  it('a small input as it is, with its numbers and flags', () => {
    const input = { command: 'npm test', timeout: 600_000, run_in_background: true, list: ['a'] };
    expect(recordedInput(input, options)).toEqual(input);
  });

  it('masks every text: by its shape, and a field by its name', () => {
    expect(
      recordedInput(
        { command: `echo ${TOKEN}`, env: { API_KEY: 'abc', [TOKEN]: 'x' }, note: OWN_SECRET },
        options
      )
    ).toEqual({
      command: `echo ${REDACTED}`,
      env: { API_KEY: REDACTED, [REDACTED]: 'x' },
      note: REDACTED,
    });
  });

  it('long texts share the budget: a short one stays whole, each long one keeps its start and end', () => {
    const LONG = 50_000;
    const { file_path, old_string, new_string } = recordedInput(
      {
        file_path: 'a.ts',
        old_string: `o${'-'.repeat(LONG)}O`,
        new_string: `n${'+'.repeat(LONG)}N`,
      },
      options
    ) as Record<string, string>;
    expect(file_path).toBe('a.ts');
    expect(old_string).toMatch(/^o-+\n<\d+ cut>\n-+O$/);
    expect(new_string).toMatch(/^n\++\n<\d+ cut>\n\++N$/);
    expect(old_string.length + new_string.length).toBeLessThan(INPUT_MAX_CHARS + 100);
    // The characters shown and the ones cut are all there were
    const cut = Number(/<(\d+) cut>/.exec(old_string)?.[1]);
    expect(old_string.replace(/\n<\d+ cut>\n/, '').length + cut).toBe(LONG + 2);
  });

  it('an input of very many small fields becomes one clipped text', () => {
    const items = Array.from({ length: 200 }, (_, i) =>
      Object.fromEntries(Array.from({ length: 20 }, (_unused, k) => [`field${k}`, i]))
    );
    const recorded = recordedInput({ items }, options);
    expect(Object.keys(recorded)).toEqual(['input']);
    expect(String(recorded.input).length).toBeLessThan(INPUT_MAX_CHARS + 50);
  });

  it('nesting is bounded', () => {
    let deep: Record<string, unknown> = { a: 1 };
    for (let i = 0; i < 5_000; i++) deep = { deep };
    expect(JSON.stringify(recordedInput(deep, options)).length).toBeLessThan(200);
  });
});

describe('clipMiddle', () => {
  it('a text within the limit stays, a longer one is cut in the middle', () => {
    expect(clipMiddle('abcdef', 3, 3, cutLine)).toBe('abcdef');
    expect(clipMiddle('abcdefg', 3, 2, cutLine)).toBe('abc\n<2 cut>\nfg');
    expect(clipMiddle('abcdefg', 3, 0, cutLine)).toBe('abc\n<4 cut>');
  });
});

describe('fitSteps', () => {
  const size = (steps: TurnStep[]) => steps.reduce((sum, item) => sum + stepBytes(item), 0);
  const OUTPUT = 'o'.repeat(1000);

  it('within the size nothing changes', () => {
    const steps = [step(1, OUTPUT), step(2, OUTPUT)];
    const before = structuredClone(steps);
    expect(fitSteps(steps, size(steps), cutLine)).toBe(size(before));
    expect(steps).toEqual(before);
  });

  it('the oldest steps lose their output first, and say so', () => {
    const steps = [step(1, OUTPUT), step(2, OUTPUT), step(3, OUTPUT)];
    const max = size(steps) - 1500;
    expect(fitSteps(steps, max, cutLine)).toBeLessThanOrEqual(max);
    expect(steps.map(({ output, outputDropped }) => [output, outputDropped])).toEqual([
      [null, true],
      [null, true],
      [OUTPUT, undefined],
    ]);
  });

  it('then most of their input, then the oldest steps go; the newest always stays', () => {
    const input = { command: 'c'.repeat(3000) };
    const steps = [1, 2, 3].map((n) => step(n, null, { input }));
    fitSteps(steps, 7000, cutLine);
    expect(String(steps[0].input.command).length).toBeLessThan(400);
    expect(steps[2].input).toEqual(input);
    fitSteps(steps, 1, cutLine);
    expect(steps.map(({ n }) => n)).toEqual([3]);
  });

  it('a running step keeps what it has', () => {
    const steps = [
      step(1, null, { status: 'running', ms: null, input: { command: 'c'.repeat(3000) } }),
      step(2, OUTPUT),
    ];
    fitSteps(steps, 3500, cutLine);
    expect(String(steps[0].input.command)).toHaveLength(3000);
    expect(steps[1].output).toBeNull();
  });
});

describe('parseTurnSteps', () => {
  const RECORD = {
    version: 1,
    turnId: 't',
    started: 5,
    updatedAt: 9,
    finished: true,
    statusLine: '✅ Done in 4 s, steps: 2',
    bashTimeoutMs: 1000,
    steps: [step(1, 'ok'), step(2, null, { outputDropped: true })],
  };

  it('reads what the worker wrote', () => {
    expect(parseTurnSteps(JSON.parse(JSON.stringify(RECORD)))).toEqual(RECORD);
  });

  it('another version: unknown fields are ignored, odd ones fall back', () => {
    const parsed = parseTurnSteps({
      version: 7,
      extra: {},
      statusLine: ' ',
      steps: [{ name: 5, input: 'x', status: 'skipped', output: { a: 1 } }, null, 'x'],
    });
    expect(parsed).toMatchObject({ version: 7, finished: false, started: 0, updatedAt: 0 });
    expect(parsed).not.toHaveProperty('statusLine');
    expect(parsed?.steps).toEqual([
      { n: 1, name: '5', input: {}, startedAt: 0, ms: null, status: 'running', output: null },
    ]);
  });

  it.each([null, 5, 'text', [], {}, { steps: 5 }, { steps: [] }, { steps: [null] }])(
    'nothing to show: %j',
    (value) => {
      expect(parseTurnSteps(value)).toBeNull();
    }
  );
});
