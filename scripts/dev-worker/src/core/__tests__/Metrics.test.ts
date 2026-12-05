import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { Metrics } from '../Metrics.js';
import { Clock } from '../Clock.js';
import { Config } from '../Config.js';
import { LogSink } from '../LogSink.js';
import { FAILURES } from '../../constants/failures.js';
import { createTestContainer } from '../../test-utils/index.js';

const NOW_MS = 1_765_000_000_000;

describe('Metrics', () => {
  let sink: MockProxy<LogSink>;
  let metrics: Metrics;

  beforeEach(() => {
    sink = mock<LogSink>();
    const clock = mock<Clock>();
    clock.now.mockReturnValue(NOW_MS);
    const container = createTestContainer();
    container.bind(LogSink).toInstance(sink);
    container.bind(Clock).toInstance(clock);
    container
      .bind(Config)
      .toInstance(new Config({ NAME_PREFIX: 'demo-prod', PROCESS_NAME: 'worker' }));
    container.bind(Metrics).toSelf();
    metrics = container.get<Metrics>(Metrics);
  });

  it('writes one embedded-metric-format line per error', () => {
    metrics.countError('S3', 'putObject');
    const line = JSON.parse(sink.write.mock.calls[0][0]);
    expect(line).toMatchObject({
      Project: 'demo-prod',
      Process: 'worker',
      Service: 'S3',
      Operation: 'putObject',
      [FAILURES.METRIC_NAME]: 1,
      _aws: {
        Timestamp: NOW_MS,
        CloudWatchMetrics: [
          {
            Namespace: FAILURES.METRIC_NAMESPACE,
            Dimensions: [['Project', 'Process', 'Service']],
            Metrics: [{ Name: FAILURES.METRIC_NAME, Unit: 'Count' }],
          },
        ],
      },
    });
  });
});
