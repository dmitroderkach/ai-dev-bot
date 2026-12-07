import { execFile } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { inject, injectable } from '../../../di/decorators';
import { WORKER } from '../../../constants/worker';
import { asClaude, claudeEnv } from '../../../utils/Isolation';
import { WorkerPaths } from '../session/WorkerPaths';

const execFileAsync = promisify(execFile);

/** Options of a shell command. */
export interface ShellOptions {
  cwd?: string;
  timeout?: number;
}

/** Uploads of Claude's files never follow a symlink (one to /proc/1/environ must not reach the bucket). */
export const NO_FOLLOW = ['--no-follow-symlinks'];

/**
 * Commands of the worker run (git, tar, npm, gh, the AWS CLI for Claude's files): with the worker's rights for its own
 * work, as Claude's user for everything in Claude's home (the working copy's hooks and package scripts, its files
 * synced to S3), so nothing Claude wrote ever runs or is read with the worker's secrets. A failed command throws.
 */
@injectable()
export class IsolationRunner {
  constructor(@inject(WorkerPaths) private readonly paths: WorkerPaths) {}

  /** A command with the worker's rights; its stdout. */
  public async sh(cmd: string, args: string[], options: ShellOptions = {}): Promise<string> {
    const { stdout } = await execFileAsync(cmd, args, {
      maxBuffer: WORKER.SHELL_MAX_BUFFER,
      ...options,
    });
    return stdout;
  }

  /** A command as Claude's user with Claude's environment: for everything in Claude's home. */
  public claudeSh(cmd: string, args: string[], options: ShellOptions = {}): Promise<string> {
    const [command, commandArgs] = asClaude(cmd, args, claudeEnv(process.env));
    return this.sh(command, commandArgs, options);
  }

  /** The AWS CLI as Claude's user (the task role reaches every user): S3 ↔ Claude's home. */
  public awsClaude(...args: string[]): Promise<string> {
    return this.claudeSh('aws', [...args, '--region', this.paths.region]);
  }

  /** Read a file of Claude's home with Claude's rights (`cat` as Claude's user). */
  public async claudeRead(path: string): Promise<Buffer> {
    const [command, commandArgs] = asClaude('cat', ['--', path], claudeEnv(process.env));
    const { stdout } = await execFileAsync(command, commandArgs, {
      encoding: 'buffer',
      maxBuffer: WORKER.SHELL_MAX_BUFFER,
    });
    return stdout;
  }

  /** Write a file into Claude's home without following a symlink planted at its name: a new file, then a rename. */
  public writeIntoClaudeHome(path: string, data: string): void {
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, data, { flag: 'wx' });
    renameSync(temporary, path);
  }
}
