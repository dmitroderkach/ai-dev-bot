import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { ClaudeUpdateMergeRequest } from '../ClaudeUpdateMergeRequest';
import { GitHubClient } from '../../clients/github/GitHubClient';
import { LambdaInvoker } from '../../clients/aws/LambdaInvoker';
import { TelegramClient } from '../../clients/telegram/TelegramClient';
import { Clock } from '../../core/Clock';
import { Config } from '../../core/Config';
import { TelegramApiError } from '../../errors/TelegramApiError';
import { Translator } from '../../i18n/Translator';
import { createTestContainer } from '../../test-utils';
import { createInstantClock } from '../../clients/__tests__/__mocks__/clock.mock';

const START = 1_000_000;
const POLL_MS = 10;
const TIMEOUT_MS = 100;
const ENV = {
  NAME_PREFIX: 'p-prod',
  PR_URL: 'https://github.com/o/r/pull/5',
  GITHUB_REPOSITORY: 'o/r',
  CHECKS_POLL_MS: String(POLL_MS),
  CHECKS_TIMEOUT_MS: String(TIMEOUT_MS),
};
const OPEN_PR = { state: 'open', head: { sha: 'abcdef1234' } };
const run = (name: string, status: string, conclusion: string | null = null) => ({
  name,
  status,
  conclusion,
});

describe('ClaudeUpdateMergeRequest', () => {
  let github: MockProxy<GitHubClient>;
  let lambda: MockProxy<LambdaInvoker>;
  let telegram: MockProxy<TelegramClient>;
  let service: ClaudeUpdateMergeRequest;
  let translator: Translator;

  function routeChecks(...rounds: ReturnType<typeof run>[][]) {
    const queue = [...rounds];
    github.getJson.mockImplementation(async (path: string) =>
      path.includes('/check-runs')
        ? { check_runs: queue.length > 1 ? queue.shift() : queue[0] }
        : OPEN_PR
    );
  }

  beforeEach(() => {
    github = mock<GitHubClient>();
    lambda = mock<LambdaInvoker>();
    telegram = mock<TelegramClient>();
    const container = createTestContainer();
    container.bind(GitHubClient).toInstance(github);
    container.bind(LambdaInvoker).toInstance(lambda);
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(Config).toInstance(new Config(ENV));
    container.bind(Clock).toInstance(createInstantClock(START));
    container.bind(ClaudeUpdateMergeRequest).toSelf();
    service = container.get<ClaudeUpdateMergeRequest>(ClaudeUpdateMergeRequest);
    translator = container.get<Translator>(Translator);
  });

  it('asks dev-ops for the merge once all checks completed twice in a row', async () => {
    routeChecks([run('lint', 'in_progress')], [run('lint', 'completed', 'success')]);
    lambda.invoke.mockResolvedValueOnce({ request_id: 'r' });
    await service.run();
    expect(lambda.invoke).toHaveBeenCalledWith('p-prod-dev-ops', { action: 'merge', pr: 5 });
    expect(github.getJson).toHaveBeenCalledWith(
      'repos/o/r/commits/abcdef1234/check-runs?per_page=100'
    );
    expect(telegram.send).not.toHaveBeenCalled();
  });

  it('tells the owner when a check failed and asks for no merge', async () => {
    routeChecks([run('lint', 'completed', 'failure')]);
    await service.run();
    expect(lambda.invoke).not.toHaveBeenCalled();
    expect(telegram.send.mock.calls[0][0]).toBe(
      '🔴 Claude Code update: the checks of PR #5 failed (lint), no merge request. You can give it to the worker: “look into PR #5”.\nhttps://github.com/o/r/pull/5'
    );
  });

  it('tells the owner in the chat language', async () => {
    translator.setLanguage('uk');
    routeChecks([run('lint', 'completed', 'failure')]);
    await service.run();
    expect(telegram.send.mock.calls[0][0]).toContain('перевірки PR #5 впали (lint)');
  });

  it('tells the owner when the checks did not finish in time', async () => {
    routeChecks([run('e2e', 'queued')]);
    await service.run();
    expect(telegram.send.mock.calls[0][0]).toContain('did not finish in 0 min (e2e)');
  });

  it('relays a refusal of dev-ops', async () => {
    routeChecks([run('lint', 'completed', 'success')]);
    lambda.invoke.mockResolvedValueOnce({ error: 'checks are not green' });
    await service.run();
    expect(telegram.send.mock.calls[0][0]).toContain(
      'dev-ops did not send the merge request for PR #5: checks are not green'
    );
  });

  it('stays quiet about a PR that is no longer open', async () => {
    github.getJson.mockResolvedValueOnce({ state: 'closed', merged: true, head: { sha: 'x' } });
    await service.run();
    expect(lambda.invoke).not.toHaveBeenCalled();
    expect(telegram.send).not.toHaveBeenCalled();
  });

  it('keeps going when the note cannot be sent', async () => {
    routeChecks([run('lint', 'completed', 'failure')]);
    telegram.send.mockRejectedValueOnce(new TelegramApiError('down', 'sendMessage', 1));
    await expect(service.run()).resolves.toBeUndefined();
  });

  it('fails without a PR number', async () => {
    const container = createTestContainer();
    container.bind(GitHubClient).toInstance(github);
    container.bind(LambdaInvoker).toInstance(lambda);
    container.bind(TelegramClient).toInstance(telegram);
    container.bind(Config).toInstance(new Config({ ...ENV, PR_URL: 'none' }));
    container.bind(Clock).toInstance(createInstantClock(START));
    container.bind(ClaudeUpdateMergeRequest).toSelf();
    await expect(
      container.get<ClaudeUpdateMergeRequest>(ClaudeUpdateMergeRequest).run()
    ).rejects.toThrow('no PR number');
  });
});
