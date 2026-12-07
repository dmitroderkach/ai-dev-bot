/** Ported from github-app-token.test.mjs (expectations unchanged): the repositories a worker App token covers. */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppTokenProvider } from '../AppTokenProvider';
import { Clock } from '../../../core/Clock';
import { Config } from '../../../core/Config';
import type { Environment } from '../../../types/environment';
import { HttpClient } from '../../../core/HttpClient';

const repositories = (env: Environment): string[] =>
  new AppTokenProvider(mock<HttpClient>(), new Config(env), new Clock()).repositories();

describe('AppTokenProvider.repositories', () => {
  it('the token covers GITHUB_REPO only by default', () => {
    assert.deepEqual(repositories({ GITHUB_REPO: 'example-owner/example-project' }), [
      'example-project',
    ]);
  });

  it('GITHUB_EXTRA_REPOS overrides the extra list; bad names and duplicates are dropped', () => {
    assert.deepEqual(
      repositories({
        GITHUB_REPO: 'o/example-project',
        GITHUB_EXTRA_REPOS: ' other , example-project, ../x, ok.repo_1 ',
      }),
      ['example-project', 'other', 'ok.repo_1']
    );
    assert.deepEqual(repositories({ GITHUB_REPO: 'o/example-project', GITHUB_EXTRA_REPOS: '' }), [
      'example-project',
    ]);
  });

  it('without GITHUB_REPO no scoping list (the App installation decides)', () => {
    assert.deepEqual(repositories({}), []);
  });
});
