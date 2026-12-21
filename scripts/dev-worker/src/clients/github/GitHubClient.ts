import { inject, injectable } from '../../di/decorators';
import { GITHUB } from '../../constants/github';
import { HttpClient } from '../../core/HttpClient';
import { GitHubApiError } from '../../errors/GitHubApiError';
import type { HttpResponse } from '../../types/http';
import type { GitHubRequest } from '../../types/github';
import { GitHubTokenSource } from './GitHubTokenSource';

/**
 * GitHub REST, the only place that calls it over HTTP: JSON reads and writes, text (a job's log, which GitHub serves
 * through a redirect) and bytes (an artifact zip). The token comes from the bound GitHubTokenSource. Retries come from
 * HttpClient; after the last attempt (or a 4xx other than 429) it throws GitHubApiError with the status.
 */
@injectable()
export class GitHubClient {
  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(GitHubTokenSource) private readonly tokens: GitHubTokenSource
  ) {}

  /** A JSON call; the answer with its headers (e.g. the token's expiration header). */
  public async request(request: GitHubRequest): Promise<HttpResponse> {
    return this.call(request.method ?? 'GET', request.path, {
      accept: 'application/vnd.github+json',
      body: request.body,
      acceptStatuses: request.acceptStatuses,
    });
  }

  /** GET and parse JSON. */
  public async getJson<T>(path: string): Promise<T> {
    return (await this.request({ path })).json<T>();
  }

  /** GET as text (a job's log; with GITHUB.RAW_MEDIA_TYPE a file of any size the API serves). */
  public async getText(path: string, accept?: string): Promise<string> {
    return (await this.call('GET', path, { accept })).body;
  }

  /** GET as bytes (an artifact archive). */
  public async getBytes(path: string): Promise<Uint8Array> {
    return (await this.call('GET', path, { binary: true })).bytes ?? new Uint8Array();
  }

  private async call(
    method: string,
    path: string,
    options: {
      accept?: string;
      body?: unknown;
      acceptStatuses?: readonly number[];
      binary?: boolean;
    }
  ): Promise<HttpResponse> {
    const token = await this.tokens.token();
    const url = path.startsWith('https://')
      ? path
      : `${GITHUB.API_BASE}/${path.replace(/^\//, '')}`;
    const operation = `${method} ${url.replace(GITHUB.API_BASE, '').split('?')[0]}`;
    try {
      return await this.http.request({
        method,
        url,
        headers: {
          ...(options.accept ? { Accept: options.accept } : {}),
          'User-Agent': GITHUB.USER_AGENT,
          'X-GitHub-Api-Version': GITHUB.API_VERSION,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        acceptStatuses: options.acceptStatuses,
        binary: options.binary,
        service: 'GitHub',
        operation,
      });
    } catch (error) {
      throw GitHubApiError.from(operation, error);
    }
  }
}
