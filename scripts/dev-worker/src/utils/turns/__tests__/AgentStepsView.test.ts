import { describe, expect, it } from 'vitest';
import { WORKER } from '../../../constants/worker';
import { createTranslator } from '../../../test-utils';
import type { TurnStep } from '../../../types/turnSteps';
import { agentStepFits, agentStepsBlocks, agentStepsText } from '../AgentStepsView';

const i18n = createTranslator();
const NAME = 'Review the PR';
const EARLIER = '… 3 earlier messages';
const step = (n: number, command = `echo ${n}`): TurnStep => ({
  n,
  name: 'Bash',
  input: { command },
  startedAt: n,
  ms: 1,
  status: 'ok',
  output: 'ok',
});
/** As many small steps as a rich message holds. */
const MANY = Array.from({ length: 133 }, (_, i) => step(i + 1, `${i + 1} ${'x'.repeat(120)}`));

describe('the steps of a subagent as one message', () => {
  it('its name, the line of what a replay left out above it, a block per step', () => {
    const blocks = agentStepsBlocks(
      i18n,
      { name: NAME, earlier: EARLIER, steps: [step(4), step(5)] },
      { finished: false }
    );
    expect(blocks.map((block) => (block.type === 'details' ? block.summary : block.text))).toEqual([
      EARLIER,
      `🔧 ${NAME}`,
      '4. Bash: echo 4 · ✅ · 0s',
      '5. Bash: echo 5 · ✅ · 0s',
    ]);
  });

  it('a step without a result once nothing more comes: the line given for it', () => {
    const running: TurnStep = { ...step(1), status: 'running', ms: null, output: null };
    const [, block] = agentStepsBlocks(
      i18n,
      { name: NAME, steps: [running] },
      { finished: true, noResult: 'none came' }
    );
    expect(block).toMatchObject({
      summary: '1. Bash: echo 1 · ⏹',
      blocks: expect.arrayContaining([{ type: 'paragraph', text: 'none came' }]),
    });
  });

  it('as plain text: a line per step, clipped only when a full rich message has to fit', () => {
    expect(agentStepsText({ name: NAME, steps: [step(1), step(2)] })).toBe(
      `🔧 ${NAME}\nBash: echo 1\nBash: echo 2`
    );
    const text = agentStepsText({ name: NAME, steps: MANY });
    expect(text.length).toBeLessThanOrEqual(WORKER.AGENT_TEXT_MAX);
    expect(text.split('\n').slice(1)).toEqual(
      MANY.map(({ n }) => expect.stringContaining(`Bash: ${n} x`) as string)
    );
  });

  it('plain text: a step fits while its whole line does', () => {
    const fits = (count: number): boolean =>
      agentStepFits(i18n, { name: NAME, steps: MANY.slice(0, count) }, MANY[count], true);
    expect(fits(5)).toBe(true);
    expect(fits(60)).toBe(false);
  });
});
