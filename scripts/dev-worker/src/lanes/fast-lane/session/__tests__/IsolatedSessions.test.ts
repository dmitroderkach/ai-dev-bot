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
import { IsolatedSessions, WEB_TOOLS, webCanUseTool, webQueryOptions } from '../IsolatedSessions';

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
});
