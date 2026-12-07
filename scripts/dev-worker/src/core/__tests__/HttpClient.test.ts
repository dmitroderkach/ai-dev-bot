import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { HttpClient } from '../HttpClient';
import { Clock } from '../Clock';
import { HTTP } from '../../constants/http';
import { HttpError } from '../../errors/HttpError';
import { NetworkError } from '../../errors/NetworkError';
import { TimeoutError } from '../../errors/TimeoutError';
import { createTestContainer } from '../../test-utils/index';
import { stubFetch, timeoutError } from '../../test-utils/fetch';

const REQUEST = {
  url: 'https://api.example.test/x',
  service: 'Example',
  operation: 'get',
} as const;
const STATUS = {
  OK: 200,
  NOT_FOUND: 404,
  BAD_REQUEST: 400,
  TOO_MANY: 429,
  UNAVAILABLE: 503,
} as const;
const RETRY_AFTER_SECONDS = 3;
const MS_PER_SECOND = 1000;

describe('HttpClient', () => {
  let clock: MockProxy<Clock>;
  let http: HttpClient;

  beforeEach(() => {
    clock = mock<Clock>();
    clock.sleep.mockResolvedValue(undefined);
    const container = createTestContainer();
    container.bind(Clock).toInstance(clock);
    container.bind(HttpClient).toSelf();
    http = container.get<HttpClient>(HttpClient);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a 2xx response with its body', async () => {
    stubFetch([{ status: STATUS.OK, body: '{"ok":true}' }]);
    const response = await http.request(REQUEST);
    expect(response.status).toBe(STATUS.OK);
    expect(response.json()).toEqual({ ok: true });
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it('reads a binary body as bytes', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(bytes))
    );
    const response = await http.request({ ...REQUEST, binary: true });
    expect([...(response.bytes ?? [])]).toEqual([...bytes]);
    expect(response.body).toBe('');
  });

  it('retries a 5xx with exponential backoff, then succeeds', async () => {
    const fetchSpy = stubFetch([
      { status: STATUS.UNAVAILABLE },
      { status: STATUS.UNAVAILABLE },
      { status: STATUS.OK, body: 'done' },
    ]);
    const response = await http.request(REQUEST);
    expect(response.body).toBe('done');
    expect(fetchSpy).toHaveBeenCalledTimes(HTTP.ATTEMPTS);
    expect(clock.sleep.mock.calls.map(([ms]) => ms)).toEqual([
      HTTP.BACKOFF_BASE_MS,
      HTTP.BACKOFF_BASE_MS * 2,
    ]);
  });

  it('throws HttpError after the last 5xx attempt', async () => {
    stubFetch(
      Array.from({ length: HTTP.ATTEMPTS }, () => ({ status: STATUS.UNAVAILABLE, body: 'down' }))
    );
    const error = await http.request(REQUEST).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({
      status: STATUS.UNAVAILABLE,
      body: 'down',
      attempts: HTTP.ATTEMPTS,
    });
  });

  it('does not retry a 4xx other than 429', async () => {
    const fetchSpy = stubFetch([{ status: STATUS.BAD_REQUEST, body: 'bad' }]);
    await expect(http.request(REQUEST)).rejects.toMatchObject({
      status: STATUS.BAD_REQUEST,
      attempts: 1,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('returns an accepted non-2xx status instead of throwing', async () => {
    stubFetch([{ status: STATUS.NOT_FOUND }]);
    const response = await http.request({ ...REQUEST, acceptStatuses: [STATUS.NOT_FOUND] });
    expect(response.status).toBe(STATUS.NOT_FOUND);
  });

  it('honours Retry-After on 429', async () => {
    stubFetch([
      { status: STATUS.TOO_MANY, headers: { 'retry-after': String(RETRY_AFTER_SECONDS) } },
      { status: STATUS.OK },
    ]);
    await http.request(REQUEST);
    expect(clock.sleep).toHaveBeenCalledWith(RETRY_AFTER_SECONDS * MS_PER_SECOND);
  });

  it("honours Telegram's parameters.retry_after on 429", async () => {
    stubFetch([
      {
        status: STATUS.TOO_MANY,
        body: JSON.stringify({ ok: false, parameters: { retry_after: RETRY_AFTER_SECONDS } }),
      },
      { status: STATUS.OK },
    ]);
    await http.request(REQUEST);
    expect(clock.sleep).toHaveBeenCalledWith(RETRY_AFTER_SECONDS * MS_PER_SECOND);
  });

  it('gives up when Retry-After is longer than the limit', async () => {
    const tooLongSeconds = HTTP.RETRY_AFTER_MAX_MS / MS_PER_SECOND + 1;
    const fetchSpy = stubFetch([
      { status: STATUS.TOO_MANY, headers: { 'retry-after': String(tooLongSeconds) } },
    ]);
    await expect(http.request(REQUEST)).rejects.toBeInstanceOf(HttpError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it('retries a timeout and throws TimeoutError after the last attempt', async () => {
    stubFetch(Array.from({ length: HTTP.ATTEMPTS }, () => ({ throws: timeoutError() })));
    const error = await http
      .request({ ...REQUEST, timeoutMs: HTTP.TIMEOUT_MS })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error).toMatchObject({ timeoutMs: HTTP.TIMEOUT_MS, attempts: HTTP.ATTEMPTS });
  });

  it('retries a network error and throws NetworkError with the cause', async () => {
    const cause = new TypeError('fetch failed');
    stubFetch(Array.from({ length: HTTP.ATTEMPTS }, () => ({ throws: cause })));
    const error = await http.request(REQUEST).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error).toMatchObject({ cause, attempts: HTTP.ATTEMPTS });
  });

  it('gives a retry up once the caller no longer wants the answer (stillWanted, asked after the wait)', async () => {
    const fetchSpy = stubFetch([{ status: STATUS.UNAVAILABLE }, { status: STATUS.OK }]);
    let wanted = true;
    clock.sleep.mockImplementation(async () => {
      wanted = false;
    });
    const error = await http
      .request({ ...REQUEST, stillWanted: () => wanted })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: STATUS.UNAVAILABLE, attempts: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('makes a single attempt when attempts is 1', async () => {
    const fetchSpy = stubFetch([{ status: STATUS.UNAVAILABLE }]);
    await expect(http.request({ ...REQUEST, attempts: 1 })).rejects.toBeInstanceOf(HttpError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('sends the method, headers and body', async () => {
    const fetchSpy = stubFetch([{ status: STATUS.OK }]);
    await http.request({ ...REQUEST, method: 'POST', headers: { 'x-a': 'b' }, body: 'payload' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(REQUEST.url);
    expect(init).toMatchObject({ method: 'POST', headers: { 'x-a': 'b' }, body: 'payload' });
  });
});
