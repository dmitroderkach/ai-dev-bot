import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../../test-utils/translator';
import { oncallLanguageName, oncallMessage, oncallReasons } from '../OncallReport';

const RUN_URL = 'https://github.com/example-owner/example-project/actions/runs/1';

describe('the on-call report texts', () => {
  it('reasons in English by default: failed checks, counts, the project reasons, a forced run', () => {
    expect(
      oncallReasons(
        createTranslator(),
        { failed: [{}, {}], flaky: [{}], reasons: ['the nightly e2e did not run'] },
        { checksOutcome: 'failure', forceReport: true }
      )
    ).toEqual([
      'the project checks failed',
      '2 failed',
      '1 flaky',
      'the nightly e2e did not run',
      'run by hand with force_report',
    ]);
  });

  it('no reason when the checks passed and found nothing (no report)', () => {
    expect(
      oncallReasons(createTranslator(), { found: false }, { checksOutcome: 'success' })
    ).toEqual([]);
  });

  it('in Ukrainian with the chat language uk', () => {
    expect(
      oncallReasons(createTranslator('uk'), { failed: [{}] }, { checksOutcome: 'failure' })
    ).toEqual(['перевірки проєкту впали', '1 впали']);
    expect(oncallLanguageName(createTranslator('uk'))).toBe('Ukrainian');
  });

  it('the message: why, the link, the report or that the investigation failed', () => {
    const i18n = createTranslator();
    expect(oncallMessage(i18n, { reasons: '1 flaky', runUrl: RUN_URL, report: 'All good.' })).toBe(
      `On-call: 1 flaky\n${RUN_URL}\n\nAll good.`
    );
    expect(oncallMessage(i18n, { reasons: '1 flaky', runUrl: RUN_URL, report: ' \n' })).toBe(
      `On-call: 1 flaky\n${RUN_URL}\n\nThe investigation failed: see the run.`
    );
  });
});
