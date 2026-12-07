import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../../test-utils';
import { renderStatus, type StatusRecord } from '../StatusView';

const i18n = createTranslator();

/** Candidate mode (modules/stack/candidate.tf): ported from main's candidate-status.test.mjs, expectations unchanged. */
const TAG = 'dev-worker-refactor-v1-20261205202735';
const MODES = {};

const lines = (record: StatusRecord) => {
  const [summary, , workerLine, fastLine] = renderStatus(i18n, record, { modes: MODES }).split(
    '\n'
  );
  return { summary, workerLine, fastLine };
};

describe('StatusView in candidate mode', () => {
  it('a running candidate worker: 🧪 in the summary and its tag on the worker line', () => {
    const { summary, workerLine, fastLine } = lines({
      worker: { state: 'running', model: 'opus', candidate: TAG },
      fastLane: { model: 'sonnet' },
    });
    expect(summary.startsWith('🇬🇧🧪🟢')).toBe(true);
    expect(workerLine.endsWith(`· 🧪 ${TAG}`)).toBe(true);
    expect(fastLine).not.toContain('🧪');
  });

  it('the candidate fast lane: 🧪 in the summary and on its line, also while the worker sleeps', () => {
    const { summary, workerLine, fastLine } = lines({
      worker: { state: 'stopped', model: 'opus' },
      fastLane: { model: 'sonnet', candidate: true },
    });
    expect(summary.startsWith('🇬🇧🧪💤')).toBe(true);
    expect(fastLine.endsWith('· 🧪 candidate')).toBe(true);
    expect(workerLine).not.toContain('🧪');
  });

  it('a stopped worker keeps its last section: its old candidate tag is not shown', () => {
    const { summary, workerLine } = lines({
      worker: { state: 'stopped', model: 'opus', candidate: TAG },
      fastLane: { model: 'sonnet' },
    });
    expect(summary.startsWith('🇬🇧💤')).toBe(true);
    expect(workerLine).not.toContain('🧪');
  });

  it('no candidate: the status is as before', () => {
    const text = renderStatus(
      i18n,
      { worker: { state: 'busy', model: 'opus', task: 'x' }, fastLane: { model: 'sonnet' } },
      { modes: MODES }
    );
    expect(text).not.toContain('🧪');
    expect(text.startsWith('🇬🇧🔵')).toBe(true);
  });
});
