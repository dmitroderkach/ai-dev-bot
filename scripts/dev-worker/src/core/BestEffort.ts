import { inject, injectable } from '../di/decorators.js';
import { FailureReporter } from './FailureReporter.js';

/** What a best-effort call is, for its failure report. */
export interface BestEffortCall {
  reason: string;
  service: string;
  operation: string;
}

/**
 * Runs a best-effort call: its failure is reported (FailureReporter.bestEffortFailed) and swallowed, the caller goes on
 * with `undefined`. The only sanctioned way to ignore a failure outside the clients (the lint rule forbids bare
 * catches).
 */
@injectable()
export class BestEffort {
  constructor(@inject(FailureReporter) private readonly failures: FailureReporter) {}

  public async run<T>(call: BestEffortCall, action: () => Promise<T>): Promise<T | undefined> {
    try {
      return await action();
    } catch (error) {
      await this.failures.bestEffortFailed({ ...call, error });
      return undefined;
    }
  }
}
