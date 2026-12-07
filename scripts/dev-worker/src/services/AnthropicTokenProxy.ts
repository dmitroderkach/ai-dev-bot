import { randomBytes } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { injectable } from '../di/decorators';
import { AppInitializationError } from '../errors/AppInitializationError';
import type { SimulatedPlanLimit } from '../types/limits';
import {
  isModelRequest,
  SIMULATED_REFUSAL,
  simulatedRefusalHeaders,
} from '../utils/claude/SimulatedLimits';

const UPSTREAM_HOST = 'api.anthropic.com';
const UPSTREAM_PORT = 443;
const PLACEHOLDER_BYTES = 24;
const BEARER_PREFIX = 7;
const HTTP_UNAUTHORIZED = 401;
const HTTP_BAD_GATEWAY = 502;
const MS_PER_SECOND = 1000;
/** Hop-by-hop headers (RFC 9110) and the ones set here. */
const DROP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'authorization',
  'x-api-key',
]);

/** The placeholder token: shaped like an OAuth token, so Claude Code takes it as one (Bearer + the OAuth beta). */
export function newPlaceholder(): string {
  return `sk-ant-oat01-proxy-${randomBytes(PLACEHOLDER_BYTES).toString('hex')}`;
}

/** The bearer token of a request (Authorization: Bearer … or x-api-key), or null. */
export function presentedToken(headers: IncomingHttpHeaders): string | null {
  const auth = headers.authorization;
  if (typeof auth === 'string' && /^Bearer /i.test(auth)) return auth.slice(BEARER_PREFIX).trim();
  return typeof headers['x-api-key'] === 'string' ? headers['x-api-key'] : null;
}

/** The headers to send upstream: hop-by-hop and credentials dropped, the real token (if any) as Bearer. */
export function upstreamHeaders(
  headers: IncomingHttpHeaders,
  token: string | null,
  host: string = UPSTREAM_HOST
): Record<string, string | string[] | undefined> {
  const result: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!DROP_HEADERS.has(name.toLowerCase())) result[name] = value;
  }
  result.host = host;
  if (token) result.authorization = `Bearer ${token}`;
  return result;
}

/** Where the proxy forwards to (tests: a local stand-in of the API). */
export interface ProxyUpstream {
  host: string;
  port: number;
  request: typeof httpsRequest;
}

const LOOPBACK_UPSTREAM = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/;
const PORT_MAX = 65535;

/**
 * The upstream of a test run (ANTHROPIC_PROXY_UPSTREAM: the agent run's isolation test, a stand-in of the API on this
 * machine), or null when unset. Only `http://127.0.0.1:<port>`: the token the proxy holds never leaves the machine
 * through it; anything else throws.
 */
export function loopbackUpstream(value: string | undefined): ProxyUpstream | null {
  if (!value) return null;
  const match = LOOPBACK_UPSTREAM.exec(value);
  const port = match ? Number(match[1]) : 0;
  if (!port || port > PORT_MAX)
    throw new AppInitializationError(
      `anthropic-proxy: the upstream ${value} is not http://127.0.0.1:<port>`
    );
  return { host: '127.0.0.1', port, request: httpRequest as typeof httpsRequest };
}

/**
 * The Claude token proxy (docs/DEV_WORKER.md, "Claude Code as a separate user"): the long-lived Claude subscription
 * token stays in this process; Claude Code gets ANTHROPIC_BASE_URL pointing here and a per-start placeholder token.
 * Every request is forwarded to the Anthropic API with the placeholder replaced by the real token, and only when it
 * carries this start's placeholder; requests without any token (Claude Code's connectivity check) go through without
 * one. A prompt injection that makes Claude send its environment somewhere gets no token. In the template's own stack,
 * a simulated plan limit (`/simlimit`: SimulatedLimitState sets `simulatedLimit`) refuses model requests here.
 */
@injectable()
export class AnthropicTokenProxy {
  private server: Server | null = null;
  public url = '';
  public placeholder = '';
  /** Tests: a local stand-in of the API. */
  public upstream: ProxyUpstream = {
    host: UPSTREAM_HOST,
    port: UPSTREAM_PORT,
    request: httpsRequest,
  };
  /** Logs a forwarding failure (set by the lane). */
  public onError: (line: string) => void = () => undefined;
  /**
   * The simulated plan limit (only ever set in the template's own stack, SimulatedLimitState): until its reset, model
   * requests are answered here as the real plan limit refuses them, without forwarding; after it they go to the API.
   */
  public simulatedLimit: SimulatedPlanLimit | null = null;

  public get started(): boolean {
    return this.server !== null;
  }

  /** Listen on 127.0.0.1 (a random port) with a new placeholder; resolves once listening. */
  public async start(token: string, host = '127.0.0.1', port = 0): Promise<void> {
    if (!token) throw new AppInitializationError('anthropic-proxy: no token');
    const placeholder = newPlaceholder();
    const server = createServer((req, res) => {
      // No token at all: forwarded without one. The placeholder: the real token. Any other token: refused.
      const presented = presentedToken(req.headers);
      if (presented !== null && presented !== placeholder) {
        res.writeHead(HTTP_UNAUTHORIZED, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'authentication_error', message: 'proxy: wrong token' },
          })
        );
        return;
      }
      const simulated = this.simulatedLimit;
      if (
        simulated &&
        simulated.resetsAt * MS_PER_SECOND > Date.now() &&
        isModelRequest(req.method, req.url)
      ) {
        req.resume();
        res.writeHead(SIMULATED_REFUSAL.STATUS, simulatedRefusalHeaders(simulated));
        res.end(JSON.stringify(SIMULATED_REFUSAL.BODY));
        return;
      }
      const upstream = this.upstream;
      const forwarded = upstream.request(
        {
          host: upstream.host,
          port: upstream.port,
          method: req.method,
          path: req.url,
          headers: upstreamHeaders(req.headers, presented === null ? null : token, upstream.host),
        },
        (upstreamRes) => {
          const headers = { ...upstreamRes.headers };
          delete headers.connection;
          delete headers['keep-alive'];
          res.writeHead(upstreamRes.statusCode ?? HTTP_BAD_GATEWAY, headers);
          upstreamRes.pipe(res);
        }
      );
      forwarded.on('error', (error) => {
        this.onError(`anthropic proxy: ${req.method} ${req.url}: ${error.message}`);
        if (!res.headersSent)
          res.writeHead(HTTP_BAD_GATEWAY, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: 'proxy: upstream failed' },
          })
        );
      });
      // A client that went away (an interrupted answer) ends the upstream request too
      res.on('close', () => {
        if (!res.writableFinished) forwarded.destroy();
      });
      req.pipe(forwarded);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve());
    });
    const { port: actual } = server.address() as AddressInfo;
    this.server = server;
    this.url = `http://${host}:${actual}`;
    this.placeholder = placeholder;
  }

  public async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    await new Promise<void>((done) => server.close(() => done()));
  }
}
