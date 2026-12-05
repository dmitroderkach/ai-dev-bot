import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../core/BestEffort';
import { Chat } from '../Chat';
import { Interactions } from '../Interactions';
import { TYPING_INTERVAL_MS, TypingKeeper } from '../TypingKeeper';
import { createTestContainer, useRealTimers } from '../../test-utils';

/** Telegram shows a chat action for about this long. */
const TELEGRAM_CHAT_ACTION_MS = 5000;

describe('TypingKeeper', () => {
  let chat: MockProxy<Chat>;
  let interactions: MockProxy<Interactions>;
  let typing: TypingKeeper;

  beforeEach(() => {
    vi.useFakeTimers();
    chat = mock<Chat>();
    interactions = mock<Interactions>();
    const bestEffort = mock<BestEffort>();
    bestEffort.run.mockImplementation((_call, action) => action());
    const container = createTestContainer();
    container.bind(Chat).toInstance(chat);
    container.bind(Interactions).toInstance(interactions);
    container.bind(BestEffort).toInstance(bestEffort);
    container.bind(TypingKeeper).toSelf();
    typing = container.get(TypingKeeper);
  });

  afterEach(useRealTimers);

  const typingCalls = () => chat.call.mock.calls.filter(([method]) => method === 'sendChatAction');

  it('is sent at once and on every interval until stopped; one timer for several messages', () => {
    interactions.waitingForOwner.mockReturnValue(false);
    typing.start();
    typing.start();
    expect(typingCalls()).toHaveLength(1);
    vi.advanceTimersByTime(TYPING_INTERVAL_MS * 2);
    expect(typingCalls()).toHaveLength(3);
    typing.stop();
    vi.advanceTimersByTime(TYPING_INTERVAL_MS);
    expect(typingCalls()).toHaveLength(3);
    typing.stop();
    expect(typing.running()).toBe(false);
  });

  it('pauses while a question waits for the owner and resumes after', () => {
    interactions.waitingForOwner.mockReturnValue(false);
    typing.start();
    interactions.waitingForOwner.mockReturnValue(true);
    vi.advanceTimersByTime(TYPING_INTERVAL_MS * 2);
    expect(typingCalls()).toHaveLength(1);
    interactions.waitingForOwner.mockReturnValue(false);
    vi.advanceTimersByTime(TYPING_INTERVAL_MS);
    expect(typingCalls()).toHaveLength(2);
    typing.stop();
  });

  it('is refreshed within the ~5 s Telegram keeps a chat action', () => {
    expect(TYPING_INTERVAL_MS).toBeLessThan(TELEGRAM_CHAT_ACTION_MS);
  });
});
