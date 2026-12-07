import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubClient } from '../GitHubClient';
import { GitHubTokenSource } from '../GitHubTokenSource';
import { AppTokenProvider } from '../AppTokenProvider';
import { DevOpsGateClient } from '../../aws/DevOpsGateClient';
import { LambdaInvoker } from '../../aws/LambdaInvoker';
import { Clock } from '../../../core/Clock';
import { Config } from '../../../core/Config';
import { HttpClient } from '../../../core/HttpClient';
import { GITHUB } from '../../../constants/github';
import { ExternalServiceError } from '../../../errors/ExternalServiceError';
import { GitHubApiError } from '../../../errors/GitHubApiError';
import { createTestContainer, stubFetch } from '../../../test-utils';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { createInstantClock } from '../../__tests__/__mocks__/clock.mock';
import { createTestPrivateKey, jwtClaims } from '../../__tests__/__mocks__/keys.mock';

const START = Date.parse('2026-12-05T12:00:00Z');
const OK = 200;
const CREATED = 201;
const NOT_FOUND = 404;
const HOUR_MS = 3_600_000;
const FILE_MODE_MASK = 0o777;
const OWNER_ONLY = 0o600;
const headersOf = (spy: ReturnType<typeof stubFetch>, call: number) =>
  spy.mock.calls[call][1]?.headers as Record<string, string>;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GitHubClient', () => {
  function clientWith(token: string | null) {
    const container = createTestContainer();
    container.bind(Clock).toInstance(createInstantClock(START));
    container.bind(HttpClient).toSelf();
    container.bind(GitHubTokenSource).toInstance(new GitHubTokenSource(token));
    container.bind(GitHubClient).toSelf();
    return container.get<GitHubClient>(GitHubClient);
  }

  it('reads JSON with the bound token', async () => {
    const spy = stubFetch([{ status: OK, body: '{"number":1}' }]);
    await expect(clientWith('t-1').getJson('repos/o/r/pulls/1')).resolves.toEqual({ number: 1 });
    expect(String(spy.mock.calls[0][0])).toBe(`${GITHUB.API_BASE}/repos/o/r/pulls/1`);
    expect(headersOf(spy, 0)).toMatchObject({
      Authorization: 'Bearer t-1',
      'X-GitHub-Api-Version': GITHUB.API_VERSION,
    });
  });

  it('reads anonymously without a token', async () => {
    const spy = stubFetch([{ status: OK, body: '{}' }]);
    await clientWith(null).getJson('/repos/o/r');
    expect(headersOf(spy, 0).Authorization).toBeUndefined();
  });

  it('throws GitHubApiError with the status and GitHub message', async () => {
    stubFetch([{ status: NOT_FOUND, body: '{"message":"Not Found"}' }]);
    const error = await clientWith('t')
      .getJson('repos/o/r/x')
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ constructor: GitHubApiError, status: NOT_FOUND });
    expect((error as Error).message).toContain('Not Found');
  });

  it('returns an accepted status instead of throwing', async () => {
    stubFetch([{ status: NOT_FOUND, body: '{}' }]);
    const response = await clientWith('t').request({
      path: 'repos/o/r/x',
      acceptStatuses: [NOT_FOUND],
    });
    expect(response.status).toBe(NOT_FOUND);
  });
});

describe('AppTokenProvider', () => {
  let privateKey: string;
  let dir: string;

  beforeAll(() => {
    privateKey = createTestPrivateKey();
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'app-token-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function providerWith(env: Record<string, string>, start = START) {
    const container = createTestContainer();
    container.bind(Clock).toInstance(createInstantClock(start));
    container.bind(HttpClient).toSelf();
    container.bind(Config).toInstance(
      new Config({
        GITHUB_APP_ID: '11',
        GITHUB_APP_INSTALLATION_ID: '22',
        GITHUB_APP_PRIVATE_KEY: privateKey,
        GITHUB_REPO: 'owner/main-repo',
        GITHUB_APP_CACHE_FILE: join(dir, 'token.json'),
        ...env,
      })
    );
    container.bind(AppTokenProvider).toSelf();
    return container.get<AppTokenProvider>(AppTokenProvider);
  }

  const minted = (token: string) => ({
    status: CREATED,
    body: JSON.stringify({ token, expires_at: new Date(START + HOUR_MS).toISOString() }),
  });

  it('mints a token for the repositories with the App JWT and caches it in a private file', async () => {
    const spy = stubFetch([minted('ghs_1')]);
    const provider = providerWith({ GITHUB_EXTRA_REPOS: 'other, bad/name' });
    await expect(provider.token()).resolves.toBe('ghs_1');
    await expect(provider.token()).resolves.toBe('ghs_1');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toBe(
      `${GITHUB.API_BASE}/app/installations/22/access_tokens`
    );
    const body = JSON.parse(String(spy.mock.calls[0][1]?.body)) as { repositories: string[] };
    expect(body.repositories).toEqual(['main-repo', 'other']);
    const jwt = headersOf(spy, 0).Authorization.replace('Bearer ', '');
    expect(jwtClaims(jwt)).toMatchObject({ iss: '11' });
    const file = join(dir, 'token.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ token: 'ghs_1' });
    expect(statSync(file).mode & FILE_MODE_MASK).toBe(OWNER_ONLY);
  });

  it('reuses the cache file of another process, but not for another repository list', async () => {
    stubFetch([minted('ghs_1'), minted('ghs_2')]);
    await providerWith({}).token();
    await expect(providerWith({}).token()).resolves.toBe('ghs_1');
    await expect(providerWith({ GITHUB_EXTRA_REPOS: 'other' }).token()).resolves.toBe('ghs_2');
  });

  it('mints again close to the expiry', async () => {
    stubFetch([minted('ghs_1'), minted('ghs_2')]);
    await providerWith({}).token();
    const late = START + HOUR_MS - GITHUB.TOKEN_REUSE_MARGIN_MS;
    await expect(providerWith({}, late).token()).resolves.toBe('ghs_2');
  });
});

describe('DevOpsGateClient', () => {
  let lambda: MockProxy<LambdaInvoker>;

  function clientWith(functionName: string) {
    lambda = mock<LambdaInvoker>();
    const container = createTestContainer();
    container.bind(LambdaInvoker).toInstance(lambda);
    container.bind(Config).toInstance(new Config({ DEV_OPS_FUNCTION: functionName }));
    container.bind(DevOpsGateClient).toSelf();
    return container.get<DevOpsGateClient>(DevOpsGateClient);
  }

  it('sends the action and returns the answer', async () => {
    const gate = clientWith('dev-ops');
    lambda.invoke.mockResolvedValueOnce({ request_id: 'r1', sha: 'abc' });
    await expect(gate.request({ action: 'merge', pr: 7 })).resolves.toEqual({
      request_id: 'r1',
      sha: 'abc',
    });
    expect(lambda.invoke).toHaveBeenCalledWith('dev-ops', { action: 'merge', pr: 7 });
  });

  it('throws when the gate refuses', async () => {
    const gate = clientWith('dev-ops');
    lambda.invoke.mockResolvedValueOnce({ error: 'PR #7 is not open' });
    await expect(gate.request({ action: 'merge', pr: 7 })).rejects.toThrow('PR #7 is not open');
  });

  it('throws when no gate function is configured', async () => {
    await expect(clientWith('').request({ action: 'plan' })).rejects.toBeInstanceOf(
      ExternalServiceError
    );
  });
});
