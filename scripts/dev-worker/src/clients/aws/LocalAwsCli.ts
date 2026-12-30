import { spawn } from 'node:child_process';
import { inject, injectable } from '../../di/decorators';
import { AWS } from '../../constants/aws';
import { Config } from '../../core/Config';
import { ShellCommandError } from '../../errors/ShellCommandError';
import type { AwsCli } from './S3TreeSync';

/**
 * The AWS CLI of a command-line entry, with the rights of the user that runs it.
 *
 * LOCK_FD: the descriptor of the lock the entry runs under (project.sh). The CLI inherits it, so the lock is held until
 * the CLI itself has ended: a killed entry must not let the next one touch the files its `aws s3 sync --delete` still
 * reads (Node passes no descriptor on by itself).
 *
 * Env: AWS_REGION, LOCK_FD.
 */
@injectable()
export class LocalAwsCli implements AwsCli {
  private readonly region: string;
  private readonly lockFd: number;

  constructor(@inject(Config) config: Config) {
    this.region = config.string('AWS_REGION', AWS.DEFAULT_REGION);
    this.lockFd = config.number('LOCK_FD', 0);
  }

  public run(...args: string[]): Promise<string> {
    const shown = ['aws', ...args];
    return new Promise((resolve, reject) => {
      const child = spawn('aws', [...args, '--region', this.region], {
        stdio: ['ignore', 'pipe', 'pipe', ...(this.lockFd ? [this.lockFd] : [])],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
      child.once('error', (error) => reject(ShellCommandError.from(shown, error)));
      child.once('close', (code, signal) => {
        if (code === 0) resolve(stdout);
        else reject(ShellCommandError.from(shown, { code: code ?? undefined, signal, stderr }));
      });
    });
  }
}
