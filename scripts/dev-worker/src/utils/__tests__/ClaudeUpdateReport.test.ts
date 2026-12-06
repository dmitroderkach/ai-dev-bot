import { describe, expect, it } from 'vitest';
import { Config } from '../../core/Config';
import { Translator } from '../../i18n/Translator';
import { createTestContainer, createTranslator } from '../../test-utils';
import { CHAT_LANGUAGE_ENV, useChatLanguageFromEnv } from '../ChatLanguageEnv';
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
const PROJECT_RUN = { ...GREEN, PR_URL: 'https://pr/5', NAME_PREFIX: 'p-prod' };
const english = createTranslator();

describe('claudeUpdateReportText', () => {
  it('announces a green update with the PR and the gate follow-up in a project', () => {
    const text = claudeUpdateReportText(english, PROJECT_RUN);
    expect(text.split('\n')[0]).toBe(
      '🆕 Claude Code 2.2 (SDK 0.4): the tests are green, the PR is ready. Once its checks pass, a merge request comes (✅ / 🚫); after the merge, a button to publish the worker image.'
    );
    expect(text).toContain('https://pr/5');
    expect(text.endsWith('https://run/1')).toBe(true);
  });

  it('asks for a template release in the template', () => {
    expect(claudeUpdateReportText(english, { ...GREEN, PR_URL: 'https://pr/5' })).toContain(
      'publish a template release'
    );
  });

  it('says the PR could not be opened', () => {
    expect(claudeUpdateReportText(english, { ...GREEN, PR_OUTCOME: 'failure' })).toContain(
      'the PR could not be opened (failure)'
    );
  });

  it('marks each failed check and keeps the old versions', () => {
    const text = claudeUpdateReportText(english, {
      ...GREEN,
      WORKER: 'failure',
      CLI_SMOKE: 'skipped',
    });
    expect(text).toContain('staying on 2.1 / 0.3');
    expect(text).toContain('🔴 worker end to end');
    expect(text).toContain('⏭ on-call CLI');
  });

  it('reports a forced run on the pinned versions', () => {
    const same = { ...GREEN, FROM_CLI: GREEN.CLI, FROM_SDK: GREEN.SDK };
    expect(claudeUpdateReportText(english, same)).toMatch(/^🔁 Check run/);
    expect(claudeUpdateReportText(english, { ...same, UNIT: 'failure' })).toMatch(/^🔴 Check run/);
  });

  it('CHAT_LANGUAGE=uk: the report in Ukrainian', () => {
    const container = createTestContainer();
    container.bind(Config).toInstance(new Config({ [CHAT_LANGUAGE_ENV]: 'uk' }));
    useChatLanguageFromEnv(container);
    const text = claudeUpdateReportText(container.get<Translator>(Translator), PROJECT_RUN);
    expect(text.split('\n')[0]).toBe(
      '🆕 Claude Code 2.2 (SDK 0.4): тести зелені, PR готовий. Коли пройдуть його перевірки, прийде запит на мердж (✅ / 🚫), після мерджу — кнопка публікації образу воркера.'
    );
    expect(text).toContain('✅ юніт-тести воркера');
  });

  it('no CHAT_LANGUAGE: English', () => {
    const container = createTestContainer();
    container.bind(Config).toInstance(new Config({}));
    useChatLanguageFromEnv(container);
    expect(container.get<Translator>(Translator).current).toBe('en');
  });
});
