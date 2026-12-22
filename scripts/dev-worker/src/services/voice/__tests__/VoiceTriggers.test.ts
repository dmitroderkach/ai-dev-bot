import { beforeEach, describe, expect, it } from 'vitest';
import { createTestContainer } from '../../../test-utils';
import { VoiceTriggers } from '../VoiceTriggers';

const FIRST = 'uuid-1';
const SECOND = 'uuid-2';
const NOTE = 'uuid-note';

/** What each message sent to Claude is answered as, taken with the answer that covers it. */
describe('VoiceTriggers', () => {
  let triggers: VoiceTriggers;

  beforeEach(() => {
    const container = createTestContainer();
    container.bind(VoiceTriggers).toSelf();
    triggers = container.get(VoiceTriggers);
  });

  it('two messages, two answers: each takes its own, once', () => {
    triggers.sent(FIRST, 'voice');
    triggers.sent(SECOND, 'voice');
    expect(triggers.take([FIRST])).toBe('voice');
    expect(triggers.take([SECOND])).toBe('voice');
    expect(triggers.take([SECOND])).toBeNull();
  });

  it('one answer for both: voice wins over text, whichever came first', () => {
    triggers.sent(FIRST, 'voice');
    triggers.sent(SECOND, 'text');
    expect(triggers.take([FIRST, SECOND])).toBe('voice');
    triggers.sent(FIRST, 'text');
    triggers.sent(SECOND, 'voice');
    expect(triggers.take([FIRST, SECOND])).toBe('voice');
  });

  it('an answer that covers no message of the owner: null, and the waiting ones stay', () => {
    triggers.sent(FIRST, 'voice');
    triggers.sent(NOTE, null);
    expect(triggers.take([])).toBeNull();
    expect(triggers.take([NOTE])).toBeNull();
    expect(triggers.take([FIRST])).toBe('voice');
  });

  it('a turn cut off by the next message passes its voice on to that one; with none waiting it ends', () => {
    triggers.sent(FIRST, 'voice');
    triggers.sent(SECOND, 'text');
    triggers.passOn(triggers.take([FIRST]));
    expect(triggers.take([SECOND])).toBe('voice');

    triggers.passOn('voice');
    triggers.sent(FIRST, 'text');
    expect(triggers.take([FIRST])).toBe('text');
  });

  it('a lost session: only the messages it had not read are kept', () => {
    triggers.sent(FIRST, 'voice');
    triggers.sent(SECOND, 'voice');
    triggers.keepOnly([SECOND]);
    expect(triggers.take([FIRST])).toBeNull();
    expect(triggers.take([SECOND])).toBe('voice');
  });
});
