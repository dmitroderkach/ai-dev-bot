import { injectable } from '../di/decorators.js';

/**
 * Where log lines go: one JSON object per line on stdout, which ECS and Lambda ship to CloudWatch Logs.
 * Tests bind their own sink (or a mock LoggerFactory) instead.
 */
@injectable()
export class LogSink {
  /** Write one complete line (no trailing newline). */
  public write(line: string): void {
    process.stdout.write(`${line}\n`);
  }
}
