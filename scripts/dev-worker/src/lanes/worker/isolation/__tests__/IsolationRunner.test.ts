import { readdirSync, readFileSync, lstatSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER } from '../../../../constants/worker';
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

  it('a failed command throws', async () => {
    const failure = new Error('exit 2');
    execFileAsync.mockRejectedValue(failure);

    await expect(runner.sh('false', [])).rejects.toBe(failure);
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
