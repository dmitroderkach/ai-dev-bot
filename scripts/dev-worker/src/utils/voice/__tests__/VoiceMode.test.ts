/** Cases of the voice reply mode (ported from session-state.test.mjs, expectations unchanged). */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { voiceReplyWanted } from '../VoiceMode';

test('voiceReplyWanted: the mode at sending time decides', () => {
  // on: every answer, also one no message of the owner started (a background task ended)
  for (const trigger of ['voice', 'text', null] as const)
    assert.equal(voiceReplyWanted('on', trigger), true);
  // auto: only the answer to the owner's voice message
  assert.equal(voiceReplyWanted('auto', 'voice'), true);
  assert.equal(voiceReplyWanted('auto', 'text'), false);
  assert.equal(voiceReplyWanted('auto', null), false);
  // off (or an unknown mode): never
  for (const trigger of ['voice', 'text', null] as const) {
    assert.equal(voiceReplyWanted('off', trigger), false);
    assert.equal(voiceReplyWanted('bogus', trigger), false);
  }
});
