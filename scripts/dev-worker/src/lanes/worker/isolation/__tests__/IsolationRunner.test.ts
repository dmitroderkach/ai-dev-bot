import { readdirSync, readFileSync, lstatSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER } from '../../../../constants/worker';
import { ShellCommandError } from '../../../../errors/ShellCommandError';
import { REDACTED } from '../../../../utils/workflows/ScrubSecrets';
import { createTestContainer } from '../../../../test-utils';
import { IsolationRunner } from '../IsolationRunner';
import type { WorkerPaths } from '../../session/WorkerPaths';
import {
  bindWorkerPaths,
  TEST_CLAUDE_USER,
  TEST_REGION,
} from '../../__tests__/__mocks__/WorkerPaths.mock';

/** execFile with its promisified form (what IsolationRunner awaits) as a separate mock. */
const { execFile, execFileAsync } = vi.hoisted(() => {
  const execFileAsync = vi.fn();
  const execFile = Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: execFileAsync,
  });
  return { execFile, execFileAsync };
});
vi.mock('node:child_process', () => ({ execFile }));

const STDOUT = 'output\n';
const CWD = '/work';
const TIMEOUT_MS = 5000;
const SECRET = 'TELEGRAM_BOT_TOKEN';
const SECRET_VALUE = 'secret-value';
const CONTENT = 'new content\n';
const OLD_CONTENT = 'old content\n';
const VICTIM_CONTENT = 'must stay\n';
/** A secret long enough to be scrubbed (ScrubSecrets: 16 characters at least). */
const SECRET_VALUE_LONG = 'secret-value-0123456789';
const SKIPPED_EXIT = 2;
const SYNC_WARNING = 'warning: Skipping file /home/worker/a.jsonl. File does not exist.\n';
const STDERR_LONG = 5000;

/** execFile's rejection: an Error with the exit code or signal and the output. */
const execFailure = (fields: { code?: number; signal?: string; stderr?: string }): Error =>
  Object.assign(new Error('Command failed: sudo -n -u worker -- /usr/bin/env -i HOME=/x git'), {
    stderr: '',
    stdout: '',
    signal: null,
    ...fields,
  });

describe('IsolationRunner', () => {
  let runner: IsolationRunner;
  let paths: WorkerPaths;

  beforeEach(() => {
    execFileAsync.mockReset();
    const container = createTestContainer();
    paths = bindWorkerPaths(container);
    container.bind(IsolationRunner).toSelf();
    runner = container.get(IsolationRunner);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const lastCall = (): unknown[] => execFileAsync.mock.calls.at(-1) ?? [];

  it("sh: the command with the worker's rights, a bounded output and the given options; its stdout", async () => {
    execFileAsync.mockResolvedValue({ stdout: STDOUT, stderr: '' });

    await expect(runner.sh('git', ['status'], { cwd: CWD, timeout: TIMEOUT_MS })).resolves.toBe(
      STDOUT
    );
    expect(lastCall()).toEqual([
      'git',
      ['status'],
      { maxBuffer: WORKER.SHELL_MAX_BUFFER, cwd: CWD, timeout: TIMEOUT_MS },
    ]);
  });

  it('a failed command throws ShellCommandError: its exit code and the end of its stderr', async () => {
    execFileAsync.mockRejectedValue(execFailure({ code: SKIPPED_EXIT, stderr: SYNC_WARNING }));

    const error = await runner.sh('aws', ['s3', 'sync', 'a', 'b']).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ShellCommandError);
    expect(error).toMatchObject({
      command: 'aws s3 sync a b',
      exitCode: SKIPPED_EXIT,
      stderr: SYNC_WARNING.trim(),
      message: `aws s3 sync a b: failed (exit ${SKIPPED_EXIT}): ${SYNC_WARNING.trim()}`,
    });
  });

  it("claudeSh's failure names the command as called, never sudo's environment; secrets scrubbed; stderr bounded", async () => {
    vi.stubEnv(SECRET, SECRET_VALUE_LONG);
    const stderr = `${'x'.repeat(STDERR_LONG)}\nfatal: token ${SECRET_VALUE_LONG} refused\n`;
    execFileAsync.mockRejectedValue(execFailure({ code: 1, stderr }));

    const error = (await runner
      .claudeSh('git', ['push', 'origin'])
      .catch((e: unknown) => e)) as ShellCommandError;

    expect(error.command).toBe('git push origin');
    expect(error.message).not.toContain('env');
    expect(error.message).not.toContain(SECRET_VALUE_LONG);
    expect(error.stderr).not.toContain(SECRET_VALUE_LONG);
    expect(error.stderr).toContain(`fatal: token ${REDACTED} refused`);
    expect(error.stderr.length).toBeLessThan(STDERR_LONG);
  });

  it('a command that never exited (a signal, a timeout): no exit code, the signal', async () => {
    execFileAsync.mockRejectedValue(execFailure({ signal: 'SIGTERM' }));

    await expect(runner.sh('npm', ['ci'])).rejects.toMatchObject({
      exitCode: null,
      signal: 'SIGTERM',
      message: 'npm ci: failed (signal SIGTERM)',
    });
  });

  it("claudeRead's failure is a ShellCommandError of `cat`", async () => {
    execFileAsync.mockRejectedValue(execFailure({ code: 1, stderr: 'cat: x: Permission denied' }));

    await expect(runner.claudeRead('x')).rejects.toMatchObject({
      constructor: ShellCommandError,
      command: 'cat -- x',
      exitCode: 1,
    });
  });

  it("claudeSh: through sudo as Claude's user, with a clean environment without the worker's secrets", async () => {
    vi.stubEnv(SECRET, SECRET_VALUE);
    execFileAsync.mockResolvedValue({ stdout: STDOUT, stderr: '' });

    await runner.claudeSh('npm', ['ci'], { cwd: CWD });

    const [command, args, options] = lastCall();
    expect(command).toBe('sudo');
    expect(args).toEqual(
      expect.arrayContaining([
        '-n',
        '-u',
        TEST_CLAUDE_USER,
        '--',
        '/usr/bin/env',
        '-i',
        'npm',
        'ci',
      ])
    );
    expect(args).toContain(`HOME=${paths.home}`);
    expect(String(args)).not.toContain(SECRET_VALUE);
    expect(options).toMatchObject({ cwd: CWD });
  });

  it("claudeSh without Claude's user: the command as is", async () => {
    vi.stubEnv('CLAUDE_USER', '');
    execFileAsync.mockResolvedValue({ stdout: STDOUT, stderr: '' });

    await runner.claudeSh('tar', ['czf', 'a.tgz']);

    expect(lastCall().slice(0, 2)).toEqual(['tar', ['czf', 'a.tgz']]);
  });

  it("awsClaude: the AWS CLI as Claude's user in the worker's region", async () => {
    vi.stubEnv('CLAUDE_USER', '');
    execFileAsync.mockResolvedValue({ stdout: STDOUT, stderr: '' });

    await runner.awsClaude('s3', 'ls');

    expect(lastCall().slice(0, 2)).toEqual(['aws', ['s3', 'ls', '--region', TEST_REGION]]);
  });

  it("claudeRead: `cat` as Claude's user, the content as a buffer", async () => {
    const content = Buffer.from(CONTENT);
    execFileAsync.mockResolvedValue({ stdout: content, stderr: Buffer.alloc(0) });
    const file = join(paths.home, 'notes.md');

    await expect(runner.claudeRead(file)).resolves.toBe(content);

    const [command, args, options] = lastCall();
    expect(command).toBe('sudo');
    expect(args).toEqual(expect.arrayContaining(['cat', '--', file]));
    expect(options).toEqual({ encoding: 'buffer', maxBuffer: WORKER.SHELL_MAX_BUFFER });
  });

  describe('writeIntoClaudeHome', () => {
    it('writes a new file and replaces an existing one, leaving no temporary file', () => {
      const file = join(paths.home, 'plan.md');
      writeFileSync(file, OLD_CONTENT);

      runner.writeIntoClaudeHome(file, CONTENT);

      expect(readFileSync(file, 'utf8')).toBe(CONTENT);
      expect(readdirSync(paths.home)).toEqual(['plan.md']);
    });

    it('never writes through a symlink planted at the name', () => {
      const victim = join(paths.home, 'victim.txt');
      const file = join(paths.home, 'plan.md');
      writeFileSync(victim, VICTIM_CONTENT);
      symlinkSync(victim, file);

      runner.writeIntoClaudeHome(file, CONTENT);

      expect(readFileSync(victim, 'utf8')).toBe(VICTIM_CONTENT);
      expect(lstatSync(file).isSymbolicLink()).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(CONTENT);
    });
  });
});
