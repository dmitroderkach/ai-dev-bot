import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * Claude Code as a separate Linux user (docs/DEV_WORKER.md, "Claude Code as a separate user"): the worker process
 * (devworker) holds the secrets; Claude Code and everything it starts run as CLAUDE_USER through sudo, with an
 * environment that carries none of them. Without CLAUDE_USER (local runs, tests) everything runs as the current user.
 */

/** Claude's Linux user, or null (no separate user). */
export function claudeUser(): string | null {
  return process.env.CLAUDE_USER || null;
}

/** Claude's home: the working copy, Claude Code's state, plans, inbox / outbox. */
export function claudeHome(): string {
  return claudeUser() ? process.env.CLAUDE_HOME || `/home/${claudeUser()}` : homedir();
}

/** Variables never passed to Claude: the worker's secrets. */
const SECRET_NAMES = new Set([
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
  'GOOGLE_TTS_API_KEY',
  'GITHUB_APP_ID',
  'GITHUB_APP_INSTALLATION_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);
/** Anything that looks like a secret is dropped too, except what Claude needs. */
const SECRET_PATTERN = /TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY/i;
const ALLOWED = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI']);

/**
 * The environment for Claude's user: `base` without the worker's secrets. `claude`: Claude Code itself (it keeps its
 * own token: the proxy's placeholder); every other command gets no Claude token either.
 */
export function claudeEnv(
  base: Record<string, string | undefined> | null | undefined,
  { claude = false }: { claude?: boolean } = {}
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(base ?? {})) {
    if (value === undefined) continue;
    if (SECRET_NAMES.has(name)) continue;
    if (name === 'CLAUDE_CODE_OAUTH_TOKEN' && !claude) continue;
    if (SECRET_PATTERN.test(name) && !ALLOWED.has(name)) continue;
    result[name] = String(value);
  }
  const user = claudeUser();
  if (user) Object.assign(result, { HOME: claudeHome(), USER: user, LOGNAME: user });
  return result;
}

/** A command as Claude's user (sudo with a clean environment), or as is without a separate user. */
export function asClaude(
  cmd: string,
  args: string[],
  environment: Record<string, string>
): [string, string[]] {
  const user = claudeUser();
  if (!user) return [cmd, args];
  const pairs = Object.entries(environment).map(([name, value]) => `${name}=${value}`);
  return ['sudo', ['-n', '-u', user, '--', '/usr/bin/env', '-i', ...pairs, cmd, ...args]];
}

/** The Agent SDK's spawnClaudeCodeProcess: Claude Code as Claude's user without the worker's secrets. */
export function spawnClaudeCode(options: {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
}): ChildProcess {
  const environment = claudeEnv(options.env, { claude: true });
  const [cmd, args] = asClaude(options.command, options.args, environment);
  return spawn(cmd, args, {
    cwd: options.cwd,
    env: claudeUser() ? { PATH: process.env.PATH } : environment,
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** A plain file (not a symlink, device or directory). */
export function isPlainFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Read a file of Claude's home with the worker's rights only when it is a plain file: never through a symlink Claude
 * could plant (to /proc/1/environ, the worker's secrets), never a FIFO that would block.
 */
export function readPlainFile(path: string): Buffer;
export function readPlainFile(path: string, encoding: BufferEncoding): string;
export function readPlainFile(path: string, encoding?: BufferEncoding): Buffer | string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a plain file: ${path}`);
    return encoding ? readFileSync(fd, encoding) : readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
