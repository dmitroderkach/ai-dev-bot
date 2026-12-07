/**
 * Where GitHubClient gets its token, bound per process: the worker's App installation token (AppTokenProvider, a
 * subclass), a fixed read-only token (the fast lane's `github_read_token`: `.toInstance(new GitHubTokenSource(value))`),
 * or none (anonymous public reads: `new GitHubTokenSource(null)`).
 */
export class GitHubTokenSource {
  constructor(private readonly value: string | null = null) {}

  /** The token to send, or null for an anonymous call. */
  public async token(): Promise<string | null> {
    return this.value;
  }
}
