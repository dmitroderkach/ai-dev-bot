/** A GitHub REST call. */
export interface GitHubRequest {
  method?: string;
  /** Path below https://api.github.com (with a leading slash) or a full URL. */
  path: string;
  body?: unknown;
  /** Statuses returned instead of thrown (e.g. 404 of a lookup). */
  acceptStatuses?: readonly number[];
}

/** An installation token with its expiry. */
export interface GitHubToken {
  token: string;
  expiresAt: number;
}

/** The output of a gh command. */
export interface GhResult {
  stdout: string;
  stderr: string;
}

/** A request to the dev-ops gate Lambda (scripts/dev-worker/dev-ops.sh). */
export type DevOpsAction =
  | { action: 'plan' }
  | { action: 'build'; image: string; ref: string }
  | { action: 'publish'; image: string }
  | { action: 'telegram' }
  | { action: 'merge'; pr: number }
  | { action: 'release' };
