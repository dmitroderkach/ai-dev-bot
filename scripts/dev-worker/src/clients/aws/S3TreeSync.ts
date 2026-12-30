import { inject, injectable } from '../../di/decorators';
import { WORKER } from '../../constants/worker';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { ShellCommandError } from '../../errors/ShellCommandError';

/** The token of the AWS CLI a process runs (AwsCli): the worker's as Claude's user, a command-line entry's its own. */
export const AWS_CLI = Symbol('AwsCli');

/** One call of the AWS CLI: its stdout; a failure throws ShellCommandError. */
export interface AwsCli {
  run(...args: string[]): Promise<string>;
}

/** Uploads of Claude's files never follow a symlink (one to /proc/1/environ must not reach the bucket). */
export const NO_FOLLOW = ['--no-follow-symlinks'];
/**
 * Restore downloads show errors and warnings only: `--quiet` hid them too (a failed start logged the command line
 * alone, 2026-12-09), and a skipped file's warning names its path.
 */
const RESTORE_OUTPUT = '--only-show-errors';

export interface UploadOptions {
  /** `--exclude` / `--include` filters, in the CLI's order. */
  filters?: string[];
  /** Files gone locally are deleted in the bucket too. Only for a folder that was restored completely. */
  deleteMissing?: boolean;
}

/**
 * Folders of Claude's home ↔ the state bucket (`aws s3 sync` / `cp`), the one mechanism for everything the worker keeps
 * there: the working copy's archive, transcripts, memory, plans (SessionPersistence) and side projects (ProjectFolders).
 * Only changed files are transferred; symlinks are never followed.
 *
 * Env: STATE_BUCKET.
 */
@injectable()
export class S3TreeSync {
  private readonly logger: Logger;
  private readonly bucket: string;

  constructor(
    @inject(AWS_CLI) private readonly cli: AwsCli,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('S3TreeSync');
    this.bucket = config.string('STATE_BUCKET', '');
  }

  /** The changed files of a folder to `prefix`. */
  public async upload(
    dir: string,
    prefix: string,
    { filters = [], deleteMissing = false }: UploadOptions = {}
  ): Promise<void> {
    await this.cli.run(
      's3',
      'sync',
      dir,
      this.uri(prefix),
      ...NO_FOLLOW,
      ...filters,
      ...(deleteMissing ? ['--delete'] : []),
      '--quiet'
    );
  }

  /** One file to `key`. */
  public async uploadFile(path: string, key: string): Promise<void> {
    await this.cli.run('s3', 'cp', path, this.uri(key), '--quiet');
  }

  /** Everything under `prefix` into a folder (`filters`: the CLI's exclude options). */
  public async download(prefix: string, dir: string, ...filters: string[]): Promise<void> {
    await this.get('sync', prefix, dir, filters);
  }

  /** One object into a file. */
  public async downloadFile(key: string, path: string): Promise<void> {
    await this.get('cp', key, path, []);
  }

  private uri(key: string): string {
    return `s3://${this.bucket}/${key}`;
  }

  /**
   * One download. A failure is tried once more after a pause (WORKER.RESTORE_ATTEMPTS); a sync that skipped files (exit
   * code 2: a file gone or unreadable meanwhile, every other one downloaded) is a warning with the skipped paths, and
   * the restore goes on. The last failure throws (ShellCommandError: its exit code and stderr reach the log line).
   */
  private async get(
    command: 'sync' | 'cp',
    key: string,
    target: string,
    filters: string[]
  ): Promise<void> {
    const source = this.uri(key);
    for (let attempt = 1; ; attempt++) {
      try {
        await this.cli.run('s3', command, source, target, ...filters, RESTORE_OUTPUT);
        return;
      } catch (error) {
        const shell = error instanceof ShellCommandError ? error : null;
        if (command === 'sync' && shell?.exitCode === WORKER.AWS_S3_SKIPPED_EXIT_CODE) {
          this.logger.warn(`restore: sync of ${source} skipped files, the rest restored`, {
            skipped: shell.stderr
              .split('\n')
              .filter(Boolean)
              .slice(0, WORKER.RESTORE_SKIPPED_SHOWN),
          });
          return;
        }
        if (attempt >= WORKER.RESTORE_ATTEMPTS) throw error;
        this.logger.warn(
          `restore: ${command} of ${source} failed (attempt ${attempt}/${WORKER.RESTORE_ATTEMPTS}), trying again`,
          { error }
        );
        await new Promise((resolve) => setTimeout(resolve, WORKER.RESTORE_RETRY_MS));
      }
    }
  }
}
