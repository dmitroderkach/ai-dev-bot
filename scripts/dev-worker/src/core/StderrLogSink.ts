import { injectable } from '../di/decorators';
import { LogSink } from './LogSink';

/**
 * Log lines on stderr: for a command-line entry whose stdout is data (GITHUB_OUTPUT lines, a JSON answer), so a log
 * line (a retry, the failure at the boundary) never mixes into it.
 */
@injectable()
export class StderrLogSink extends LogSink {
  public override write(line: string): void {
    process.stderr.write(`${line}\n`);
  }
}
