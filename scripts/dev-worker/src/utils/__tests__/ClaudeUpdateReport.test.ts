import { describe, expect, it } from 'vitest';
import { claudeUpdateReportText, type ClaudeUpdateRun } from '../ClaudeUpdateReport';

const GREEN: ClaudeUpdateRun = {
  UNIT: 'success',
  SMOKE: 'success',
  WORKER: 'success',
  FAST_LANE: 'success',
  CLI_SMOKE: 'success',
  CLI: '2.2',
  SDK: '0.4',
  FROM_CLI: '2.1',
  FROM_SDK: '0.3',
  RUN_URL: 'https://run/1',
};

describe('claudeUpdateReportText', () => {
  it('announces a green update with the PR and the gate follow-up in a project', () => {
    const text = claudeUpdateReportText({
      ...GREEN,
      PR_URL: 'https://pr/5',
      NAME_PREFIX: 'p-prod',
    });
    expect(text.split('\n')[0]).toBe(
      '🆕 Claude Code 2.2 (SDK 0.4): тести зелені, PR готовий. Коли пройдуть його перевірки, прийде запит на мердж (✅ / 🚫), після мерджу — кнопка публікації образу воркера.'
    );
    expect(text).toContain('https://pr/5');
    expect(text.endsWith('https://run/1')).toBe(true);
  });

  it('asks for a template release in the template', () => {
    expect(claudeUpdateReportText({ ...GREEN, PR_URL: 'https://pr/5' })).toContain(
      'опублікуй реліз шаблону'
    );
  });

  it('says the PR could not be opened', () => {
    expect(claudeUpdateReportText({ ...GREEN, PR_OUTCOME: 'failure' })).toContain(
      'PR не вдалося відкрити (failure)'
    );
  });

  it('marks each failed check and keeps the old versions', () => {
    const text = claudeUpdateReportText({ ...GREEN, WORKER: 'failure', CLI_SMOKE: 'skipped' });
    expect(text).toContain('лишаємось на 2.1 / 0.3');
    expect(text).toContain('🔴 воркер end to end');
    expect(text).toContain('⏭ CLI онколу');
  });

  it('reports a forced run on the pinned versions', () => {
    const same = { ...GREEN, FROM_CLI: GREEN.CLI, FROM_SDK: GREEN.SDK };
    expect(claudeUpdateReportText(same)).toMatch(/^🔁 Перевірочний прогін/);
    expect(claudeUpdateReportText({ ...same, UNIT: 'failure' })).toMatch(/^🔴 Перевірочний прогін/);
  });
});
