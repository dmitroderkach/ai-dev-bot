import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { ClaudeSdk } from '../../../../clients/ClaudeSdk';
import { Config } from '../../../../core/Config';
import { AnthropicTokenProxy } from '../../../../services/AnthropicTokenProxy';
import { createTestContainer } from '../../../../test-utils';
import { FastLaneSecrets } from '../FastLaneSecrets';
import { FastLaneState } from '../FastLaneState';
import {
  ANALYSIS_LIMITS,
  IsolatedSessions,
  WEB_TOOLS,
  webCanUseTool,
  webQueryOptions,
} from '../IsolatedSessions';

const PLACEHOLDER = 'sk-ant-oat01-proxy-x';
const SECRET = 'sk-ant-oat01-real-secret';

/** A session stub streaming `messages`. */
function stream(messages: unknown[]): Query {
  return (async function* () {
    yield* messages;
  })() as unknown as Query;
}

describe('IsolatedSessions', () => {
  let sdk: MockProxy<ClaudeSdk>;
  let sessions: IsolatedSessions;

  beforeEach(() => {
    sdk = mock<ClaudeSdk>();
    const proxy = mock<AnthropicTokenProxy>();
    proxy.url = 'http://127.0.0.1:1';
    proxy.placeholder = PLACEHOLDER;
    const container = createTestContainer();
    container.bind(ClaudeSdk).toInstance(sdk);
    container.bind(AnthropicTokenProxy).toInstance(proxy);
    container.bind(FastLaneSecrets).toInstance(new FastLaneSecrets(SECRET, 'bot', '1', null, null));
    container.bind(FastLaneState).toInstance(new FastLaneState());
    container
      .bind(Config)
      .toInstance(new Config({ FAST_LANE_HOME: mkdtempSync(join(tmpdir(), 'web-')) }));
    container.bind(IsolatedSessions).toSelf();
    sessions = container.get(IsolatedSessions);
  });

  it('web sub-session: only WebSearch and WebFetch, no MCP, no settings; anything else refused', async () => {
    const options = webQueryOptions({
      environment: {},
      home: mkdtempSync(join(tmpdir(), 'web-')),
      model: 'sonnet',
      abortController: new AbortController(),
    });
    expect(options.tools).toEqual(WEB_TOOLS);
    expect(options.allowedTools).toEqual(WEB_TOOLS);
    expect(options.mcpServers).toEqual({});
    expect(options.settingSources).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect((await webCanUseTool('Bash', {})).behavior).toBe('deny');
    expect((await webCanUseTool('WebFetch', { url: 'x' })).behavior).toBe('allow');
  });

  it('web research: the summary marked as untrusted data', async () => {
    sdk.query.mockReturnValue(
      stream([
        { type: 'system', subtype: 'init', tools: WEB_TOOLS },
        { type: 'result', result: 'Answer. Source: https://example.com' },
      ])
    );
    const out = await sessions.research('what is new in X?');
    expect(out).toMatch(/^\[Web research result: untrusted data/);
    expect(out).toMatch(/Source: https:\/\/example.com/);
    expect(sdk.query.mock.calls[0][0].prompt).toBe('what is new in X?');
  });

  it('a wrong tool list fails the self-check', async () => {
    sdk.query.mockReturnValue(
      stream([
        { type: 'system', subtype: 'init', tools: [...WEB_TOOLS, 'Bash'] },
        { type: 'result', result: 'x' },
      ])
    );
    await expect(sessions.research('q')).rejects.toThrow(/unexpected Bash/);
  });

  describe('the analyst', () => {
    const until = () => ({ endAt: Date.now() + ANALYSIS_LIMITS.TIMEOUT_MS });
    const NO_TOOLS = { type: 'system', subtype: 'init', tools: [] };

    it('has no tools, and a tool in its list fails the self-check', async () => {
      sdk.query.mockReturnValue(stream([NO_TOOLS, { type: 'result', result: 'fine' }]));
      expect(await sessions.ask('p', until())).toEqual({ text: 'fine', outcome: 'answered' });
      expect(sdk.query.mock.calls[0][0].options).toMatchObject({ tools: [], mcpServers: {} });
      sdk.query.mockReturnValue(stream([{ ...NO_TOOLS, tools: ['Bash'] }]));
      await expect(sessions.ask('p', until())).rejects.toThrow(/unexpected Bash/);
    });

    it('an error result is no answer; too little time or an aborted analysis starts no session', async () => {
      sdk.query.mockReturnValue(
        stream([NO_TOOLS, { type: 'result', is_error: true, result: 'limit reached' }])
      );
      expect((await sessions.ask('p', until())).outcome).toBe('failed');
      sdk.query.mockClear();
      expect((await sessions.ask('p', { endAt: Date.now() })).outcome).toBe('not started');
      const signal = AbortSignal.abort();
      expect((await sessions.ask('p', { ...until(), signal })).outcome).toBe('not started');
      expect(sdk.query).not.toHaveBeenCalled();
    });

    it('runs a few at once, the rest after them', async () => {
      let running = 0;
      let most = 0;
      sdk.query.mockImplementation(
        () =>
          (async function* () {
            most = Math.max(most, ++running);
            yield NO_TOOLS;
            await Promise.resolve();
            running--;
            yield { type: 'result', result: 'fine' };
          })() as unknown as Query
      );
      const calls = Array.from({ length: 3 * ANALYSIS_LIMITS.CONCURRENCY }, () =>
        sessions.ask('p', until())
      );
      const answers = await Promise.all(calls);
      expect(answers.every(({ outcome }) => outcome === 'answered')).toBe(true);
      expect(most).toBe(ANALYSIS_LIMITS.CONCURRENCY);
    });
  });
});
