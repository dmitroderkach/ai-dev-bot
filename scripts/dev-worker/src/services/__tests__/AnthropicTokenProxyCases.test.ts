/** Ported from anthropic-proxy.test.mjs (expectations unchanged): the Claude token proxy. */
import assert from 'node:assert/strict';
import { afterAll as after, beforeAll as before, test, vi } from 'vitest';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AnthropicTokenProxy,
  loopbackUpstream,
  newPlaceholder,
  presentedToken,
  upstreamHeaders,
} from '../AnthropicTokenProxy';
import { SIMULATED_REFUSAL } from '../../utils/claude/SimulatedLimits';

const REAL = 'sk-ant-oat01-real-token-for-the-test';
interface Seen {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

let api: Server;
let seen: Seen[] = [];
let proxy: AnthropicTokenProxy;

before(async () => {
  // Stand-in of the Anthropic API: records what it got, answers with a streamed body
  api = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-ratelimit-test': '1' });
      res.write('event: one\n\n');
      setTimeout(() => res.end('event: two\n\n'), 10);
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
  proxy = new AnthropicTokenProxy();
  proxy.upstream = {
    host: '127.0.0.1',
    port: (api.address() as AddressInfo).port,
    request: httpRequest,
  };
  await proxy.start(REAL);
});

after(async () => {
  await proxy.close();
  await new Promise((resolve) => api.close(resolve));
});

async function call({
  method = 'POST',
  path = '/v1/messages?beta=true',
  headers = {},
  body = '',
} = {}) {
  const res = await fetch(`${proxy.url}${path}`, {
    method,
    headers,
    ...(method === 'POST' ? { body } : {}),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('the placeholder: forwarded with the real token, body and stream passed through', async () => {
  seen = [];
  const res = await call({
    headers: {
      authorization: `Bearer ${proxy.placeholder}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'content-type': 'application/json',
    },
    body: '{"model":"x"}',
  });
  assert.equal(res.status, 200);
  assert.equal(res.text, 'event: one\n\nevent: two\n\n');
  assert.equal(res.headers.get('x-ratelimit-test'), '1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/v1/messages?beta=true');
  assert.equal(seen[0].headers.authorization, `Bearer ${REAL}`);
  assert.equal(seen[0].headers['anthropic-beta'], 'oauth-2025-04-20');
  assert.equal(seen[0].body, '{"model":"x"}');
});

test('any other token: refused, nothing forwarded', async () => {
  seen = [];
  for (const headers of [
    { authorization: 'Bearer sk-ant-oat01-someone-else' },
    { authorization: `Bearer ${REAL}` },
    { 'x-api-key': 'sk-ant-api03-other' },
  ]) {
    const res = await call({ headers });
    assert.equal(res.status, 401);
  }
  assert.equal(seen.length, 0);
});

test('no token (connectivity check): forwarded without one', async () => {
  seen = [];
  const res = await call({ method: 'HEAD', path: '/api/hello' });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.authorization, undefined);
});

test('upstreamHeaders: hop-by-hop and credentials dropped, host set', () => {
  const headers = upstreamHeaders(
    {
      host: '127.0.0.1:1234',
      connection: 'keep-alive',
      authorization: 'Bearer placeholder',
      'x-api-key': 'k',
      'anthropic-version': '2023-06-01',
    },
    REAL
  );
  assert.deepEqual(headers, {
    'anthropic-version': '2023-06-01',
    host: 'api.anthropic.com',
    authorization: `Bearer ${REAL}`,
  });
  assert.equal(upstreamHeaders({ authorization: 'Bearer x' }, null).authorization, undefined);
});

test('presentedToken and newPlaceholder', () => {
  assert.equal(presentedToken({ authorization: 'Bearer abc' }), 'abc');
  assert.equal(presentedToken({ 'x-api-key': 'k' }), 'k');
  assert.equal(presentedToken({}), null);
  const a = newPlaceholder();
  assert.match(a, /^sk-ant-oat01-proxy-[0-9a-f]{48}$/);
  assert.notEqual(a, newPlaceholder());
});

const SIM = {
  NOW_MS: Date.UTC(2026, 11, 7, 12, 0, 0),
  MINUTES_MS: 3 * 60 * 1000,
  AFTER_MS: 1000,
  MS_PER_SECOND: 1000,
} as const;

test('a simulated limit: model requests refused like the plan limit until the reset, forwarded after', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(SIM.NOW_MS);
    const resetsAt = (SIM.NOW_MS + SIM.MINUTES_MS) / SIM.MS_PER_SECOND;
    proxy.simulatedLimit = { claim: 'seven_day', resetsAt };
    const headers = { authorization: `Bearer ${proxy.placeholder}` };
    seen = [];
    const refused = await call({ headers, body: '{"model":"x"}' });
    assert.equal(refused.status, SIMULATED_REFUSAL.STATUS);
    assert.deepEqual(JSON.parse(refused.text), SIMULATED_REFUSAL.BODY);
    assert.equal(refused.headers.get('anthropic-ratelimit-unified-status'), 'rejected');
    assert.equal(refused.headers.get('anthropic-ratelimit-unified-reset'), String(resetsAt));
    assert.equal(
      refused.headers.get('anthropic-ratelimit-unified-representative-claim'),
      'seven_day'
    );
    assert.equal(refused.headers.get('anthropic-ratelimit-unified-7d-status'), 'rejected');
    assert.equal(refused.headers.get('retry-after'), String(SIM.MINUTES_MS / SIM.MS_PER_SECOND));
    // Other calls (not a model request) still reach the API
    const other = await call({ method: 'GET', path: '/api/oauth/usage', headers });
    assert.equal(other.status, 200);
    assert.deepEqual(
      seen.map((entry) => entry.url),
      ['/api/oauth/usage']
    );

    vi.setSystemTime(SIM.NOW_MS + SIM.MINUTES_MS + SIM.AFTER_MS);
    seen = [];
    const forwarded = await call({ headers, body: '{"model":"x"}' });
    assert.equal(forwarded.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/v1/messages?beta=true');
  } finally {
    proxy.simulatedLimit = null;
    vi.useRealTimers();
  }
});

const LOOPBACK_PORT = 41234;

test("the isolation test's upstream: only http://127.0.0.1:<port>, so the token never leaves the machine", () => {
  assert.equal(loopbackUpstream(undefined), null);
  assert.equal(loopbackUpstream(''), null);
  const upstream = loopbackUpstream(`http://127.0.0.1:${LOOPBACK_PORT}`);
  assert.equal(upstream?.host, '127.0.0.1');
  assert.equal(upstream?.port, LOOPBACK_PORT);
  assert.equal(upstream?.request, httpRequest);
  for (const value of [
    `https://127.0.0.1:${LOOPBACK_PORT}`,
    `http://localhost:${LOOPBACK_PORT}`,
    `http://127.0.0.1.example.com:${LOOPBACK_PORT}`,
    `http://example.com:${LOOPBACK_PORT}`,
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    'http://127.0.0.1',
  ])
    assert.throws(() => loopbackUpstream(value), /is not http:\/\/127\.0\.0\.1:<port>/, value);
});
