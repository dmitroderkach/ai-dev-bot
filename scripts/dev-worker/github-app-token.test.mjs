/** Unit tests of github-app-token.mjs: `node --test scripts/dev-worker/*.test.mjs`. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tokenRepositories } from './github-app-token.mjs';

test('the token covers GITHUB_REPO only by default', () => {
  assert.deepEqual(tokenRepositories({ GITHUB_REPO: 'example-owner/example-project' }), [
    'example-project',
  ]);
});

test('GITHUB_EXTRA_REPOS overrides the extra list; bad names and duplicates are dropped', () => {
  assert.deepEqual(
    tokenRepositories({
      GITHUB_REPO: 'o/example-project',
      GITHUB_EXTRA_REPOS: ' other , example-project, ../x, ok.repo_1 ',
    }),
    ['example-project', 'other', 'ok.repo_1']
  );
  assert.deepEqual(
    tokenRepositories({ GITHUB_REPO: 'o/example-project', GITHUB_EXTRA_REPOS: '' }),
    ['example-project']
  );
});

test('without GITHUB_REPO no scoping list (the App installation decides)', () => {
  assert.deepEqual(tokenRepositories({}), []);
});
