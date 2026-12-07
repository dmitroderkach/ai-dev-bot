import { createSign } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { inject, injectable } from '../../di/decorators';
import { GITHUB } from '../../constants/github';
import { Clock } from '../../core/Clock';
import { Config } from '../../core/Config';
import { HttpClient } from '../../core/HttpClient';
import { GitHubApiError } from '../../errors/GitHubApiError';
import { GitHubTokenSource } from './GitHubTokenSource';

/** What the worker needs; the App may have no more than its own permissions anyway. */
const PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  workflows: 'write',
  actions: 'write',
  checks: 'read',
  statuses: 'read',
} as const;

/** The cache file's content. */
interface CachedToken {
  token: string;
  expires_at: string;
  repositories: string[] | null;
}

/**
 * Installation tokens of the dev worker's own GitHub App (docs/DEV_WORKER.md, "Claude Code as a separate user"),
 * scoped to GITHUB_REPO plus GITHUB_EXTRA_REPOS, with the worker's permissions. A token lives an hour: kept (in memory
 * and in GITHUB_APP_CACHE_FILE, mode 600) until GITHUB.TOKEN_REUSE_MARGIN_MS before it expires; a token minted for
 * another repository list is not reused. Failures throw GitHubApiError.
 *
 * Env: GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_REPO, GITHUB_EXTRA_REPOS,
 * GITHUB_APP_CACHE_FILE (optional).
 */
@injectable()
export class AppTokenProvider extends GitHubTokenSource {
  private memory?: CachedToken;

  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(Config) private readonly config: Config,
    @inject(Clock) private readonly clock: Clock
  ) {
    super(null);
  }

  /** The repository names the token is scoped to: GITHUB_REPO's, then the extra ones, without duplicates. */
  public repositories(): string[] {
    const main = this.config.string('GITHUB_REPO', '').split('/')[1];
    if (!main) return [];
    const extra = this.config
      .list('GITHUB_EXTRA_REPOS')
      .filter((name) => /^[A-Za-z0-9._-]+$/.test(name));
    return [...new Set([main, ...extra])];
  }

  public async token(): Promise<string> {
    const repositories = this.repositories();
    const reusable = [this.memory, this.readCache()].find(
      (entry): entry is CachedToken =>
        entry !== undefined &&
        JSON.stringify(entry.repositories ?? null) === JSON.stringify(repositories) &&
        Date.parse(entry.expires_at) - this.clock.now() > GITHUB.TOKEN_REUSE_MARGIN_MS
    );
    if (reusable) return reusable.token;
    const fresh = await this.mint(repositories);
    this.memory = fresh;
    this.writeCache(fresh);
    return fresh.token;
  }

  private async mint(repositories: string[]): Promise<CachedToken> {
    let answer: { token?: string; expires_at?: string };
    try {
      const response = await this.http.request({
        method: 'POST',
        url: `${GITHUB.API_BASE}/app/installations/${this.config.required('GITHUB_APP_INSTALLATION_ID')}/access_tokens`,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.appJwt()}`,
          'User-Agent': GITHUB.USER_AGENT,
          'X-GitHub-Api-Version': GITHUB.API_VERSION,
        },
        body: JSON.stringify({
          ...(repositories.length ? { repositories } : {}),
          permissions: PERMISSIONS,
        }),
        service: 'GitHub',
        operation: 'installationToken',
      });
      answer = response.json();
    } catch (error) {
      throw GitHubApiError.from('installationToken', error);
    }
    if (!answer.token || !answer.expires_at) {
      throw new GitHubApiError(
        'GitHub installationToken: no token in the answer',
        'installationToken',
        1
      );
    }
    return { token: answer.token, expires_at: answer.expires_at, repositories };
  }

  private appJwt(): string {
    const now = Math.floor(this.clock.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iat: now - GITHUB.JWT_BACKDATE_S,
      exp: now + GITHUB.JWT_LIFETIME_S,
      iss: this.config.required('GITHUB_APP_ID'),
    })}`;
    const key = this.config.required('GITHUB_APP_PRIVATE_KEY').replace(/\\n/g, '\n');
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key, 'base64url')}`;
  }

  private readCache(): CachedToken | undefined {
    const file = this.config.string('GITHUB_APP_CACHE_FILE');
    if (!file || !existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as CachedToken;
    } catch {
      // A broken cache file is replaced by the next mint
      return undefined;
    }
  }

  private writeCache(entry: CachedToken): void {
    const file = this.config.string('GITHUB_APP_CACHE_FILE');
    if (!file) return;
    writeFileSync(`${file}.tmp`, JSON.stringify(entry), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }
}
