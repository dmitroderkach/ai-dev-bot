/** Unit tests of project.mjs: `node --test scripts/dev-worker/*.test.mjs`. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectConfig, renderPrompt } from './project.mjs';

test('renderPrompt fills the project names and keeps unknown placeholders', () => {
  const config = { repo: 'o/app', repoName: 'app', projectName: 'app', namePrefix: 'app-prod' };
  assert.equal(
    renderPrompt('{{REPO_NAME}} at {{REPO}}: {{PROJECT}}-* in {{NAME_PREFIX}} / {{OTHER}}', config),
    'app at o/app: app-* in app-prod / {{OTHER}}'
  );
});

test('project names come from the environment the stack module sets', () => {
  assert.deepEqual(
    projectConfig({ GITHUB_REPO: 'owner/my-app', DEV_OPS_FUNCTION: 'my-app-prod-dev-ops' }),
    { repo: 'owner/my-app', repoName: 'my-app', namePrefix: 'my-app-prod', projectName: 'my-app' }
  );
  assert.equal(projectConfig({ DEV_BOT_FUNCTION: 'x-staging-dev-bot' }).projectName, 'x');
});

test('explicit NAME_PREFIX / PROJECT_NAME win; without anything the repository name', () => {
  assert.deepEqual(projectConfig({ GITHUB_REPO: 'o/r', NAME_PREFIX: 'p-qa', PROJECT_NAME: 'p' }), {
    repo: 'o/r',
    repoName: 'r',
    namePrefix: 'p-qa',
    projectName: 'p',
  });
  assert.deepEqual(projectConfig({}), {
    repo: '',
    repoName: 'project',
    namePrefix: 'project',
    projectName: 'project',
  });
});
