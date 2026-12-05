import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMockLogger } from '../../../test-utils';
import { runtimeLoop } from '../LambdaRuntime';

const DEADLINE_AHEAD_MS = 60_000;

/** What the runtime loop posted back. */
interface Posted {
  url: string;
  body: string;
}

describe('runtimeLoop', () => {
  let server: Server;
  let api: string;
  let posted: Posted[];

  beforeEach(async () => {
    posted = [];
    let next = 0;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (String(req.url).endsWith('/next')) {
          next++;
          res.writeHead(200, {
            'lambda-runtime-aws-request-id': `r${next}`,
            'lambda-runtime-deadline-ms': String(Date.now() + DEADLINE_AHEAD_MS),
          });
          res.end(JSON.stringify({ wake: true, n: next }));
          return;
        }
        posted.push({ url: String(req.url), body });
        res.end('{}');
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    api = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    server.close();
  });

  it('answers one invocation through the Runtime API and reports an error', async () => {
    const logger = createMockLogger();
    await runtimeLoop(async (event) => ({ got: event.n }), { api, logger, once: true });
    await runtimeLoop(
      async () => {
        throw new Error('boom');
      },
      { api, logger, once: true }
    );
    expect(posted[0].url).toBe('/2018-06-01/runtime/invocation/r1/response');
    expect(JSON.parse(posted[0].body)).toEqual({ got: 1 });
    expect(posted[1].url).toBe('/2018-06-01/runtime/invocation/r2/error');
    expect(posted[1].body).toMatch(/boom/);
    expect(logger.error).toHaveBeenCalledWith('invocation failed', expect.anything());
  });
});
