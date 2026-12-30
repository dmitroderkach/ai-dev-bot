import { chmodSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../../../core/Config';
import { ShellCommandError } from '../../../errors/ShellCommandError';
import { createTestContainer } from '../../../test-utils';
import { LocalAwsCli } from '../LocalAwsCli';

const RUNNABLE = 0o755;
const EXIT_CODE = 2;
/** A stand-in for the AWS CLI: its arguments, the file behind its third descriptor, and a failure on request. */
const FAKE_AWS = `#!/bin/sh
[ "$1" = fail ] && { echo "first" >&2; echo "AccessDenied" >&2; exit ${EXIT_CODE}; }
echo "$@"
readlink "/proc/$$/fd/3" || true
`;

describe('LocalAwsCli', () => {
  let dir: string;

  const cli = (env: Record<string, string> = {}): LocalAwsCli => {
    const container = createTestContainer();
    container.bind(Config).toInstance(new Config({ AWS_REGION: 'eu-west-1', ...env }));
    container.bind(LocalAwsCli).toSelf();
    return container.get(LocalAwsCli);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aws-cli-'));
    writeFileSync(join(dir, 'aws'), FAKE_AWS);
    chmodSync(join(dir, 'aws'), RUNNABLE);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('the output of a call, in the region of the process', async () => {
    expect(await cli().run('s3', 'ls')).toMatch(/^s3 ls --region eu-west-1\n/);
  });

  it("the CLI holds its command's lock too: it is free only once both have ended", async () => {
    const lock = join(dir, 'lock');
    const output = await cli({ LOCK_FD: String(openSync(lock, 'w')) }).run('s3', 'sync');
    expect(output).toContain(lock);
    expect(await cli().run('s3', 'sync')).not.toContain(lock);
  });

  it('a failure names the command, its exit code and its last line', async () => {
    const failure = await cli()
      .run('fail')
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ShellCommandError);
    expect(failure).toMatchObject({ exitCode: EXIT_CODE, stderr: 'first\nAccessDenied' });
    vi.stubEnv('PATH', join(dir, 'nowhere'));
    await expect(cli().run('s3', 'ls')).rejects.toThrow(/ENOENT/);
  });
});
