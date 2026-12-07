import { execFile } from 'node:child_process';
import { injectable } from '../../di/decorators';
import { GITHUB } from '../../constants/github';
import { GitHubApiError } from '../../errors/GitHubApiError';
import type { GhResult } from '../../types/github';

/**
 * The `gh` CLI where it stays (calls Claude's tools also make, through the image's gh wrapper and its token broker):
 * one command with arguments (never a shell), bounded in time and output. A non-zero exit throws GitHubApiError with
 * gh's message.
 */
@injectable()
export class GhCli {
  public async run(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<GhResult> {
    const operation = `gh ${args[0] ?? ''}`;
    return new Promise((resolve, reject) => {
      execFile(
        'gh',
        args,
        { env, timeout: GITHUB.GH_TIMEOUT_MS, maxBuffer: GITHUB.GH_MAX_BUFFER },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout: String(stdout), stderr: String(stderr) });
            return;
          }
          const message = String(stderr ?? '').trim() || error.message;
          reject(
            new GitHubApiError(
              `${operation}: ${message.slice(0, GITHUB.GH_ERROR_CHARS)}`,
              operation,
              1,
              error
            )
          );
        }
      );
    });
  }
}
