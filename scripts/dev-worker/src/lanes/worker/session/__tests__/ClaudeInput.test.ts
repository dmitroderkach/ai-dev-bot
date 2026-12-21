import { beforeEach, describe, expect, it } from 'vitest';
import { createTestContainer } from '../../../../test-utils';
import { ClaudeInput } from '../ClaudeInput';

const FIRST = 'first message';
const SECOND = 'second message';
const NOTE = 'a note for the next step';

describe('ClaudeInput', () => {
  let input: ClaudeInput;

  beforeEach(() => {
    const container = createTestContainer();
    container.bind(ClaudeInput).toSelf();
    input = container.get(ClaudeInput);
  });

  it('yields the messages sent before it is read, in order, as user messages', async () => {
    input.send(FIRST);
    input.send(NOTE, 'next');
    const messages = input.messages();

    const first = await messages.next();
    const second = await messages.next();

    expect(first.value).toMatchObject({
      type: 'user',
      message: { role: 'user', content: FIRST },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    });
    expect(first.value).not.toHaveProperty('priority');
    expect(second.value).toMatchObject({ message: { content: NOTE }, priority: 'next' });
  });

  it('waits while the queue is empty and wakes up on the next message', async () => {
    const messages = input.messages();
    const waiting = messages.next();
    let done = false;
    void waiting.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);

    input.send(FIRST);
    expect((await waiting).value).toMatchObject({ message: { content: FIRST } });

    const next = messages.next();
    input.send(SECOND);
    expect((await next).value).toMatchObject({ message: { content: SECOND } });
    expect(input['wake']).toBeNull();
  });

  it('every message has a uuid of its own (its answer names it); unread: the ones no session has read', async () => {
    const first = input.send(FIRST);
    const second = input.send(SECOND);
    expect(first).not.toBe(second);
    expect(input.unread()).toEqual([first, second]);

    expect((await input.messages().next()).value).toMatchObject({ uuid: first });
    expect(input.unread()).toEqual([second]);
  });

  it('a message sent between two sessions goes to the next one, not to the one that ended', async () => {
    const ended = input.messages();
    const lastRead = ended.next();
    await Promise.resolve();

    input.detach();
    input.send(FIRST);

    expect((await lastRead).done).toBe(true);
    expect((await input.messages().next()).value).toMatchObject({ message: { content: FIRST } });
  });
});
