import { inject, injectable } from '../di/decorators.js';
import { FAILURES } from '../constants/failures.js';
import { Clock } from './Clock.js';
import { Config } from './Config.js';
import { LogSink } from './LogSink.js';

/**
 * CloudWatch metrics through the embedded metric format: one JSON log line per data point, which CloudWatch Logs turns
 * into a metric (Lambda does it for every log group; no PutMetricData call, no extra permission). Dimensions: the
 * project (NAME_PREFIX), the process (PROCESS_NAME: worker, fast-lane, a CLI) and the service.
 */
@injectable()
export class Metrics {
  constructor(
    @inject(LogSink) private readonly sink: LogSink,
    @inject(Config) private readonly config: Config,
    @inject(Clock) private readonly clock: Clock
  ) {}

  /** Count one final failure of `service` (metric FAILURES.METRIC_NAME). */
  public countError(service: string, operation: string): void {
    this.sink.write(
      JSON.stringify({
        _aws: {
          Timestamp: this.clock.now(),
          CloudWatchMetrics: [
            {
              Namespace: FAILURES.METRIC_NAMESPACE,
              Dimensions: [['Project', 'Process', 'Service']],
              Metrics: [{ Name: FAILURES.METRIC_NAME, Unit: 'Count' }],
            },
          ],
        },
        Project: this.config.string('NAME_PREFIX', 'dev-worker'),
        Process: this.config.string('PROCESS_NAME', 'dev-worker'),
        Service: service,
        Operation: operation,
        [FAILURES.METRIC_NAME]: 1,
      })
    );
  }
}
