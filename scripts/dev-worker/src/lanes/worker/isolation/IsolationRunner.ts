import { execFile } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { inject, injectable } from '../../../di/decorators';
import { WORKER } from '../../../constants/worker';
import { ShellCommandError } from '../../../errors/ShellCommandError';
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
 * synced to S3), so nothing Claude wrote ever runs or is read with the worker's secrets. A failed command throws
 * ShellCommandError with its exit code and the end of its stderr (scrubbed, bounded), named by the command as called
 * (never the `sudo … env -i` wrapper with its environment).
 */
@injectable()
export class IsolationRunner {
  constructor(@inject(WorkerPaths) private readonly paths: WorkerPaths) {}

  /** A command with the worker's rights; its stdout. */
  public sh(cmd: string, args: string[], options: ShellOptions = {}): Promise<string> {
    return this.run(cmd, args, options, [cmd, ...args]);
  }

  /** A command as Claude's user with Claude's environment: for everything in Claude's home. */
  public claudeSh(cmd: string, args: string[], options: ShellOptions = {}): Promise<string> {
    const [command, commandArgs] = asClaude(cmd, args, claudeEnv(process.env));
    return this.run(command, commandArgs, options, [cmd, ...args]);
  }

  /** Run `cmd`; a failure is a ShellCommandError naming `shown`. */
  private async run(
    cmd: string,
    args: string[],
    options: ShellOptions,
    shown: string[]
  ): Promise<string> {
    try {
      const { stdout } = await execFileAsync(cmd, args, {
        maxBuffer: WORKER.SHELL_MAX_BUFFER,
        ...options,
      });
      return stdout;
    } catch (error) {
      throw ShellCommandError.from(shown, error);
    }
  }

  /** The AWS CLI as Claude's user (the task role reaches every user): S3 ↔ Claude's home. */
  public awsClaude(...args: string[]): Promise<string> {
    return this.claudeSh('aws', [...args, '--region', this.paths.region]);
  }

  /** Read a file of Claude's home with Claude's rights (`cat` as Claude's user). */
  public async claudeRead(path: string): Promise<Buffer> {
    const [command, commandArgs] = asClaude('cat', ['--', path], claudeEnv(process.env));
    try {
      const { stdout } = await execFileAsync(command, commandArgs, {
        encoding: 'buffer',
        maxBuffer: WORKER.SHELL_MAX_BUFFER,
      });
      return stdout;
    } catch (error) {
      throw ShellCommandError.from(['cat', '--', path], error);
    }
  }

  /** Write a file into Claude's home without following a symlink planted at its name: a new file, then a rename. */
  public writeIntoClaudeHome(path: string, data: string): void {
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, data, { flag: 'wx' });
    renameSync(temporary, path);
  }
}
