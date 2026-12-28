/**
 * The step details of a turn against Telegram's documented limits of a rich message (fakes/rich-message.mjs, what the
 * fake Bot API refuses): every page of any turn and every message of a subagent's steps is one Telegram takes, and no step
 * is lost or split.
 */
import { describe, expect, it } from 'vitest';
import { richMessageProblem } from './fakes/rich-message.mjs';
import { LANGUAGES } from '../src/constants/i18n';
import { TURN_STEPS } from '../src/constants/turnSteps';
import { Translator } from '../src/i18n/Translator';
import type { RichDetails } from '../src/types/richMessage';
import type { TurnStep, TurnStepsRecord } from '../src/types/turnSteps';
import { agentStepFits, agentStepsBlocks } from '../src/utils/turns/AgentStepsView';
import { recordedInput, recordedOutput } from '../src/utils/turns/StepRecording';
import { stepsPage } from '../src/utils/turns/StepsView';

const TURN_ID = '0b9f3c1e-1111-4222-8333-444455556666';
const moment = () => '27 Dec 14:32';
/** The longest status line: a step's text and the background tasks. */
const STATUS = `⏳ Working… step 1000\n${'s'.repeat(500)}\nIn the background: 12`;
const HUGE = 300_000;

/** A running turn of `count` equal steps, recorded as the worker records them. */
function turn(count: number, name: string, input: Record<string, unknown>, output: string) {
  const options = { secrets: [], cutLine: (cut: number) => `… ${cut} characters cut …` };
  const record: TurnStepsRecord = {
    version: TURN_STEPS.VERSION,
    turnId: TURN_ID,
    started: 1,
    updatedAt: 2,
    finished: false,
    steps: Array.from({ length: count }, (_, i) => ({
      n: i + 1,
      name,
      input: recordedInput(input, options),
      startedAt: 1,
      ms: 1,
      status: 'ok',
      output: recordedOutput(output, options),
    })),
  };
  return record;
}

/** What, how many steps, the tool, its input, its output. */
const STEP_KINDS: [string, number, string, Record<string, unknown>, string][] = [
  ['huge commands and outputs', 9, 'Bash', { command: 'c '.repeat(HUGE) }, 'o '.repeat(HUGE)],
  ['emoji', 9, 'Bash', { command: '🚀'.repeat(HUGE) }, '🚀'.repeat(HUGE)],
  ['a JSON input full of line ends', 9, 'mcp__x', { text: '\n"'.repeat(HUGE) }, 'ok'],
  [
    'huge edits',
    9,
    'Edit',
    {
      file_path: 'p'.repeat(HUGE),
      old_string: '\n'.repeat(HUGE),
      new_string: 'n\n'.repeat(HUGE),
    },
    'ok',
  ],
  [
    'a huge prompt',
    9,
    'Agent',
    { description: 'd '.repeat(HUGE), prompt: 'p '.repeat(HUGE) },
    'ok',
  ],
  ['very many small steps', 1_000, 'Bash', { command: 'ls', description: 'List' }, 'ok'],
];

describe("step details within Telegram's limits", () => {
  it.each(LANGUAGES)('%s: a small turn', (language) => {
    const i18n = new Translator();
    i18n.setLanguage(language);
    const { blocks } = stepsPage(
      i18n,
      turn(2, 'Bash', { command: 'ls' }, 'ok'),
      moment,
      STATUS,
      TURN_STEPS.OPEN
    );
    expect(richMessageProblem({ blocks })).toBeNull();
  });

  it.each(STEP_KINDS)('%s: every page', (_what, count, name, input, output) => {
    const i18n = new Translator();
    const record = turn(count, name, input, output);
    const seen: number[] = [];
    // As the owner walks them: the first page, then "▶️" until it leads to the newest steps
    for (let index = 0, asked = '0'; ; index++) {
      const { blocks, keyboard } = stepsPage(i18n, record, moment, STATUS, asked);
      expect(richMessageProblem({ blocks })).toBeNull();
      seen.push(
        ...blocks.slice(2).map((block) => parseInt(String((block as RichDetails).summary), 10))
      );
      if (asked === TURN_STEPS.OPEN) {
        expect(index).toBeGreaterThan(0);
        // Asked for past the end or in an unknown way: the last page too
        for (const other of ['9999', 'odd'])
          expect(stepsPage(i18n, record, moment, STATUS, other).blocks).toEqual(blocks);
        break;
      }
      const next = keyboard.inline_keyboard.flat().find(({ text }) => text === '▶️');
      asked = String(next?.callback_data).split(':')[2];
      if (asked !== TURN_STEPS.OPEN) expect(asked).toBe(String(index + 1));
    }
    expect(seen).toEqual(record.steps.map(({ n }) => n));
  });

  it.each(STEP_KINDS)(
    '%s: the messages of a subagent, while its steps run and once every result came',
    (_what, count, name, input, output) => {
      const i18n = new Translator();
      const { steps } = turn(count, name, input, output);
      const head = { name: 'n'.repeat(HUGE), earlier: '… 1000 earlier messages' };
      const messages: TurnStep[][] = [];
      const running = (step: TurnStep): TurnStep => ({
        ...step,
        ms: null,
        status: 'running',
        output: null,
      });
      for (const step of steps) {
        const last = messages.at(-1);
        if (last && agentStepFits(i18n, { ...head, steps: last }, running(step), false))
          last.push(running(step));
        else messages.push([running(step)]);
      }
      expect(messages.length).toBeGreaterThan(1);
      expect(messages.flat().map(({ n }) => n)).toEqual(steps.map(({ n }) => n));
      for (const kept of messages) {
        const ended = kept.map(({ n }) => ({ ...steps[n - 1], ms: 65_000 }));
        for (const [shown, finished] of [
          [kept, false],
          [kept, true],
          [ended, false],
        ] as const) {
          const blocks = agentStepsBlocks(i18n, { ...head, steps: shown }, { finished });
          expect(richMessageProblem({ blocks })).toBeNull();
        }
      }
    }
  );

  it('the check itself refuses what Telegram documents as wrong', () => {
    const line = { type: 'paragraph', text: 'x' };
    let nested: unknown = line;
    for (let i = 0; i < 20; i++) nested = { type: 'details', summary: 's', blocks: [nested] };
    for (const message of [
      {},
      { blocks: [] },
      { blocks: [line], html: 'x' },
      { blocks: [{ type: 'paragraph' }] },
      { blocks: [{ type: 'paragraph', text: ' ' }] },
      { blocks: [{ type: 'paragraph', text: { type: 'huge', text: 'x' } }] },
      { blocks: [{ type: 'code', text: 'x' }] },
      { blocks: [{ type: 'pre', text: 'x', lang: 'bash' }] },
      { blocks: [{ type: 'details', summary: 's', blocks: [line], is_open: false }] },
      { blocks: Array.from({ length: 501 }, () => line) },
      { blocks: [{ type: 'pre', text: 'x'.repeat(32_769) }] },
      { blocks: [nested] },
    ])
      expect(richMessageProblem(message)).toEqual(expect.any(String));
  });
});
