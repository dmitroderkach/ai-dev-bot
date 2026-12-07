import { createTranslator } from '../../../../test-utils/translator';
import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { GitHubClient } from '../../../../clients/github/GitHubClient';
import { GitHubTokenSource } from '../../../../clients/github/GitHubTokenSource';
import { StateStore } from '../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { StateConflictError } from '../../../../errors/StateConflictError';
import { StateStoreError } from '../../../../errors/StateStoreError';
import { Chat } from '../../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { createTestContainer } from '../../../../test-utils';
import { tokenWarningKey } from '../../../../utils/fast-lane/GitHubTokenExpiry';
import { FastLaneGitHub } from '../FastLaneGitHub';

const KEY = tokenWarningKey('2026-11-16', 'expiring');

describe('FastLaneGitHub', () => {
  let store: MockProxy<StateStore>;
  let github: FastLaneGitHub;

  beforeEach(() => {
    store = mock<StateStore>();
    const container = createTestContainer();
    container.bind(GitHubClient).toInstance(mock<GitHubClient>());
    container.bind(GitHubTokenSource).toInstance(new GitHubTokenSource(null));
    container.bind(StateStore).toInstance(store);
    container.bind(Chat).toInstance(mock<Chat>());
    container.bind(OwnerTimeZone).toInstance(new OwnerTimeZone(createTranslator()));
    container.bind(BestEffort).toInstance(mock<BestEffort>());
    container.bind(Config).toInstance(new Config({}));
    container.bind(FastLaneGitHub).toSelf();
    github = container.get(FastLaneGitHub);
  });

  it('claimMarker: only the call that creates the day marker may send the token warning', async () => {
    const objects = new Set<string>();
    store.put.mockImplementation(async (key) => {
      if (objects.has(key)) throw new StateConflictError(key);
      objects.add(key);
      return undefined;
    });
    const results = await Promise.all([
      github.claimMarker(KEY, '{}'),
      github.claimMarker(KEY, '{}'),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(store.put).toHaveBeenCalledWith(KEY, '{}', { ifNoneMatch: '*' });
    expect(await github.claimMarker(tokenWarningKey('2026-11-17', 'expiring'), '{}')).toBe(true);
  });

  it('claimMarker: any other failure is thrown', async () => {
    store.put.mockRejectedValue(new StateStoreError('boom', 'put', 1));
    await expect(github.claimMarker(KEY, '{}')).rejects.toThrow('boom');
  });
});
