/**
 * The fast lane's isolation (docs/DEV_WORKER.md "Fast lane", fail closed): the Claude Code process's environment, built
 * from scratch, and the self-checks before Claude starts (the environment, the reported tool list).
 */

/** The only environment variables Claude Code gets in the fast lane (everything else is never passed). */
export const CHILD_ENV_NAMES = [
  'PATH',
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'DISABLE_AUTOUPDATER',
  'CLAUDE_CODE_TRANSCRIPT_LOCAL_GC',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
];

/** The environment of the Claude Code process, built from scratch: the proxy's URL and placeholder, nothing else. */
export function childEnv({
  home,
  proxyUrl,
  placeholder,
  path = '/usr/local/bin:/usr/bin:/bin',
}: {
  home: string;
  proxyUrl: string;
  placeholder: string;
  path?: string;
}): Record<string, string> {
  return {
    PATH: path,
    HOME: home,
    CLAUDE_CONFIG_DIR: `${home}/.claude`,
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: '1',
    // No telemetry, error reporting or update checks: nothing but the API (through the proxy) on the session start
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ANTHROPIC_BASE_URL: proxyUrl,
    CLAUDE_CODE_OAUTH_TOKEN: placeholder,
  };
}

/** A secret shorter than this is not looked for in the environment (too many false matches). */
const SECRET_MIN_LENGTH = 8;

/**
 * The isolation self-check before Claude starts (fail closed): the child environment has only the allowed names, its
 * token is the proxy's placeholder, and no secret value appears in it. Returns a list of problems (empty = ok).
 */
export function checkChildEnv(
  environment: Record<string, string>,
  { placeholder, secrets = [] }: { placeholder: string; secrets?: string[] }
): string[] {
  const problems: string[] = [];
  for (const name of Object.keys(environment)) {
    if (!CHILD_ENV_NAMES.includes(name)) problems.push(`unexpected variable ${name}`);
  }
  if (environment.CLAUDE_CODE_OAUTH_TOKEN !== placeholder) {
    problems.push('the Claude token is not the proxy placeholder');
  }
  const values = Object.values(environment).join('\n');
  for (const secret of secrets) {
    if (secret && secret.length >= SECRET_MIN_LENGTH && values.includes(secret))
      problems.push('a secret value in the environment');
  }
  return problems;
}

/**
 * The tool list Claude Code reports at start (system init) must be exactly the expected one. Returns the unexpected
 * and the missing names.
 */
export function checkToolList(
  tools: string[] | null | undefined,
  expected: string[]
): { unexpected: string[]; missing: string[] } {
  const got = new Set(tools ?? []);
  const want = new Set(expected);
  return {
    unexpected: [...got].filter((name) => !want.has(name)),
    missing: [...want].filter((name) => !got.has(name)),
  };
}
