import { existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { WORKER } from '../../../../constants/worker';
import { Config } from '../../../../core/Config';
import { createTestContainer } from '../../../../test-utils';
import { GitHubBroker } from '../GitHubBroker';

const { execFile, createServer, server } = vi.hoisted(() => ({
  execFile: vi.fn(),
  createServer: vi.fn(),
  server: { listen: vi.fn(), unref: vi.fn() },
}));
vi.mock('node:child_process', () => ({ execFile }));
vi.mock('node:http', () => ({ createServer }));

const TOKEN = 'ghs_installation_token';
const SOCKET_MODE = 0o660;
const PERMISSION_BITS = 0o777;
const HTTP = { OK: 200, NOT_FOUND: 404, BAD_GATEWAY: 502 } as const;
const STALE = 'stale socket';

describe('GitHubBroker', () => {
  let broker: GitHubBroker;
  let socket: string;
  let handler: RequestListener;
  let res: MockProxy<ServerResponse>;

  beforeEach(() => {
    execFile.mockReset();
    createServer.mockReset();
    server.listen.mockReset();
    socket = join(mkdtempSync(join(tmpdir(), 'broker-')), 'github.sock');
    createServer.mockImplementation((listener: RequestListener) => {
      handler = listener;
      return server;
    });
    // Listening creates the socket file, then runs the callback
    server.listen.mockImplementation((path: string, callback: () => void) => {
      writeFileSync(path, '');
      callback();
    });
    res = mock<ServerResponse>();
    res.writeHead.mockReturnValue(res);
    const container = createTestContainer();
    container.bind(Config).toInstance(new Config({ GITHUB_BROKER_SOCKET: socket }));
    container.bind(GitHubBroker).toSelf();
    broker = container.get(GitHubBroker);
  });

  const request = (method: string, url: string): IncomingMessage => {
    const req = mock<IncomingMessage>();
    req.method = method;
    req.url = url;
    return req;
  };

  it("replaces a stale socket and opens the new one to Claude's group only", () => {
    writeFileSync(socket, STALE);

    broker.start();

    expect(server.listen).toHaveBeenCalledWith(socket, expect.any(Function));
    expect(existsSync(socket)).toBe(true);
    expect(statSync(socket).size).toBe(0);
    expect(statSync(socket).mode & PERMISSION_BITS).toBe(SOCKET_MODE);
    expect(server.unref).toHaveBeenCalled();
  });

  it('GET /token: a fresh installation token as plain text', () => {
    execFile.mockImplementation((_file, _args, _options, callback) =>
      callback(null, `${TOKEN}\n`, '')
    );
    broker.start();

    handler(request('GET', '/token'), res);

    expect(execFile).toHaveBeenCalledWith(
      'github-app-token',
      [],
      { timeout: WORKER.GITHUB_TOKEN_TIMEOUT_MS },
      expect.any(Function)
    );
    expect(res.writeHead).toHaveBeenCalledWith(HTTP.OK, { 'Content-Type': 'text/plain' });
    expect(res.end).toHaveBeenCalledWith(TOKEN);
  });

  it('a failed token: 502 without a body', () => {
    execFile.mockImplementation((_file, _args, _options, callback) =>
      callback(new Error('no key'), '', '')
    );
    broker.start();

    handler(request('GET', '/token'), res);

    expect(res.writeHead).toHaveBeenCalledWith(HTTP.BAD_GATEWAY);
    expect(res.end).toHaveBeenCalledWith();
  });

  it('anything else: 404, no token asked for', () => {
    broker.start();

    handler(request('POST', '/token'), res);
    handler(request('GET', '/other'), res);

    expect(res.writeHead).toHaveBeenCalledTimes(2);
    expect(res.writeHead).toHaveBeenNthCalledWith(1, HTTP.NOT_FOUND);
    expect(res.writeHead).toHaveBeenNthCalledWith(2, HTTP.NOT_FOUND);
    expect(execFile).not.toHaveBeenCalled();
  });
});
