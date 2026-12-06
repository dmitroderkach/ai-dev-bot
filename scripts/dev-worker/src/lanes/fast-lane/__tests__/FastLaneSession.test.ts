import { beforeEach, describe, expect, it } from 'vitest';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { Translator } from '../../../i18n/Translator';
import { createTestContainer } from '../../../test-utils';
import type { ContextUsage } from '../../../types/settings';
import { FastLaneSession } from '../FastLaneSession';
import { bindSessionMocks, type SessionMocks } from './__mocks__/FastLaneSession.mock';

const BEFORE: ContextUsage = { percentage: 40, totalTokens: 80_000 };
const AFTER: ContextUsage = { percentage: 5, totalTokens: 10_000 };

/** A live session stub: the stream given and its context usage figures, one per call. */
function liveSession(messages: unknown[], usage: ContextUsage[]): Query {
  const stream = (async function* () {
    for (const message of messages) yield message;
  })();
  return Object.assign(stream, { getContextUsage: async () => usage.shift() }) as unknown as Query;
}

describe('FastLaneSession', () => {
  let mocks: SessionMocks;
  let session: FastLaneSession;
  let translator: Translator;

  beforeEach(() => {
    const container = createTestContainer();
    mocks = bindSessionMocks(container);
    session = container.get(FastLaneSession);
    translator = container.get(Translator);
  });

  it('has nothing to compact without a live session', async () => {
    expect(await session.compactOwn('keep it')).toBe('no session');
    expect(mocks.chat.say).toHaveBeenLastCalledWith(expect.stringMatching(/no live session now/));
  });

  it('does not compact while a turn runs', async () => {
    session['session'] = liveSession([], []);
    session['sessionAlive'] = true;
    mocks.state.turnActive = true;
    expect(await session.compactOwn('')).toBe('busy');
    expect(mocks.chat.say).toHaveBeenLastCalledWith(expect.stringMatching(/is answering now/));
  });

  it("compacts its own live session: '/compact' sent by the handler, one line back", async () => {
    const usage = [BEFORE, AFTER];
    session['session'] = liveSession([], usage);
    session['sessionAlive'] = true;
    expect(await session.compactOwn('  keep the PR list ')).toBe('started');
    const input = session['inputQueue'];
    expect(input.at(-1)?.message.content).toBe('/compact keep the PR list');

    // Its result is reported in one line instead of a model answer, and the lane is free again
    session['session'] = liveSession([{ type: 'result', subtype: 'success', result: '' }], usage);
    await session['consume']();
    expect(mocks.chat.say).toHaveBeenLastCalledWith(
      '🗜 Fast lane: Context compacted: 40% (80k) → 5% (10k)'
    );
    expect(mocks.state.turnActive).toBe(false);
    expect(mocks.state.compacting).toBeNull();
  });

  it('says it in the chat language', async () => {
    translator.setLanguage('uk');
    expect(await session.compactOwn('')).toBe('no session');
    expect(mocks.chat.say).toHaveBeenLastCalledWith(
      '🗜 Лямбда: живої сесії зараз немає, стискати нічого; наступна почнеться зі збереженої'
    );
  });
});
