/** Cases of the chat log lines (ported from session-state.test.mjs, expectations unchanged). */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { appendChatLog, CHAT_LOG_TEXT_MAX, chatLogEntry } from '../ChatLogEntries';

test('chatLogEntry and appendChatLog: clipped texts, newest lines kept, broken lines dropped', () => {
  const NOW = new Date('2026-11-16T10:00:00Z');
  const entry = chatLogEntry('owner', 'y'.repeat(CHAT_LOG_TEXT_MAX + 50), {
    kind: 'voice',
    now: NOW,
  });
  assert.deepEqual(Object.keys(entry), ['at', 'role', 'kind', 'text']);
  assert.equal(entry.text.length, CHAT_LOG_TEXT_MAX);
  assert.equal(chatLogEntry('worker', 'hi', { now: NOW }).kind, undefined);

  const MAX = 3;
  let content = 'not json\n';
  for (let i = 0; i < 5; i++) content = appendChatLog(content, { n: i } as never, MAX);
  const lines = content
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(lines, [{ n: 2 }, { n: 3 }, { n: 4 }]);
  assert.ok(content.endsWith('\n'));
});
