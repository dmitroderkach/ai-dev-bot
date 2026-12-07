/** Cases of what the worker reads from Claude Code's messages (ported from session-state.test.mjs, expectations unchanged). */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'vitest';
import { createTranslator, must } from '../../../test-utils';
import { stubProjectEnv } from '../../../test-utils/project-env';
import { apiErrorKind, classifierDenial, notificationText } from '../ClaudeMessages';

beforeEach(() => stubProjectEnv());

const english = createTranslator();

test('API errors in plain words: overloaded, auth, context, 429, 5xx, network; others unknown', () => {
  const kind = (text: string) => apiErrorKind(english, text);
  assert.deepEqual(must(kind('API Error: 529 {"type":"overloaded_error"}')).retry, true);
  assert.match(must(kind('API Error: 529 Overloaded')).text, /overloaded/);
  assert.equal(must(kind('API Error: 401 authentication_error: invalid token')).retry, false);
  assert.match(must(kind('Prompt is too long')).text, /compact/);
  assert.match(must(kind('API Error: 429 rate_limit_error')).text, /Too many requests/);
  assert.match(must(kind('API Error: 500 {"type":"api_error"}')).text, /5xx/);
  assert.match(must(kind('Request timed out')).text, /timed out/);
  assert.equal(kind('Some tool failed: file not found'), null);
  assert.equal(kind(''), null);
  assert.equal(
    must(apiErrorKind(createTranslator('uk'), 'API Error: 529 Overloaded')).text,
    '🌩 Claude зараз перевантажений (529). Спробуй за кілька хвилин.'
  );
});

test('classifierDenial: the auto mode classifier refusal and its reason, nothing else', () => {
  const refusal =
    'Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Unsanctioned ' +
    'Communication]. If you have other tasks that do not depend on this action, continue working on those.';
  assert.deepEqual(classifierDenial(refusal), { reason: 'Unsanctioned Communication' });
  assert.deepEqual(classifierDenial([{ type: 'text', text: refusal }]), {
    reason: 'Unsanctioned Communication',
  });
  assert.deepEqual(
    classifierDenial(
      'Permission for this action was denied by the Claude Code auto mode classifier.'
    ),
    { reason: null }
  );
  assert.equal(classifierDenial('Exit code 1\nPermission denied'), undefined);
  assert.equal(classifierDenial('The owner declined this action.'), undefined);
  assert.equal(classifierDenial(undefined), undefined);
});

test("notificationText: a background task's notification in one line, its description from its start", () => {
  const starts = new Map([['bg-2', { task_id: 'bg-2', description: 'Tests' }]]);
  assert.equal(
    notificationText({ task_id: 'bg-2', status: 'completed', summary: 'exit code 0' }, starts),
    '[Background task "Tests" (bg-2) completed: exit code 0]'
  );
  assert.equal(notificationText({ task_id: 'a-1' }, starts), '[Background task a-1 finished]');
});
