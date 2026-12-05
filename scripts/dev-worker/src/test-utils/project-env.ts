import { vi } from 'vitest';

/** The example project of the tests (the names the module derives from the repository). */
export const EXAMPLE_REPO = 'example-owner/example-project';

/**
 * The project's environment as the stack gives it, with nothing of the process running the tests (the dev worker's
 * own NAME_PREFIX, DEV_OPS_FUNCTION … would name another project). Undo with vi.unstubAllEnvs().
 */
export function stubProjectEnv(
  repo: string = EXAMPLE_REPO,
  extra: Record<string, string> = {}
): void {
  vi.stubEnv('GITHUB_REPO', repo);
  for (const name of [
    'NAME_PREFIX',
    'PROJECT_NAME',
    'DEV_OPS_FUNCTION',
    'DEV_BOT_FUNCTION',
    'TRUSTED_GITHUB_LOGINS',
    'MEMORY_PROJECT',
  ])
    vi.stubEnv(name, '');
  for (const [name, value] of Object.entries(extra)) vi.stubEnv(name, value);
}
