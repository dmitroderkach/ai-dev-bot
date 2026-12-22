import { beforeEach, describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CloudWatchLogsClient } from '../CloudWatchLogsClient';
import { AwsClients } from '../AwsClients';
import { Clock } from '../../../core/Clock';
import { AWS } from '../../../constants/aws';
import { createTestContainer } from '../../../test-utils';
import { createAwsClientsMock, type AwsSends } from './__mocks__/AwsClients.mock';

const NOW = 1000;
const PAGES = 3;
const QUERY = {
  group: '/aws/lambda/x',
  start: 1,
  end: 100,
  pattern: 'ERROR',
  limit: 20_000,
  chars: 1_000_000,
  until: NOW + 1,
};

describe('CloudWatchLogsClient', () => {
  let logs: CloudWatchLogsClient;
  let sends: AwsSends;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    const clock = mock<Clock>();
    clock.now.mockReturnValue(NOW);
    container.bind(Clock).toInstance(clock);
    container.bind(CloudWatchLogsClient).toSelf();
    logs = container.get<CloudWatchLogsClient>(CloudWatchLogsClient);
  });

  it('lists every page of log groups', async () => {
    sends.logs
      .mockResolvedValueOnce({ logGroups: [{ logGroupName: 'a' }], nextToken: 't' })
      .mockResolvedValueOnce({ logGroups: [{ logGroupName: 'b' }] });
    await expect(logs.groups('/aws/')).resolves.toEqual(['a', 'b']);
  });

  it('reads every page of the range and joins them', async () => {
    for (let page = 0; page < PAGES; page++)
      sends.logs.mockResolvedValueOnce({
        events: [{ timestamp: page, message: `m${page}` }],
        nextToken: page < PAGES - 1 ? `t${page}` : undefined,
      });
    const result = await logs.filter(QUERY);
    expect(result.truncated).toBe(false);
    expect(result.events.map(({ message }) => message)).toEqual(['m0', 'm1', 'm2']);
    const inputs = sends.logs.mock.calls.map(
      ([command]) => (command as FilterLogEventsCommand).input
    );
    expect(inputs[0]).toMatchObject({
      logGroupName: QUERY.group,
      filterPattern: 'ERROR',
      limit: AWS.LOGS_PAGE_EVENTS,
    });
    expect(inputs.map(({ nextToken }) => nextToken)).toEqual([undefined, 't0', 't1']);
  });

  it('stops at the events, the characters or the moment asked for and says the range had more', async () => {
    const page = { events: [{ timestamp: 1, message: 'x'.repeat(10) }], nextToken: 'more' };
    sends.logs.mockResolvedValue(page);
    for (const bound of [{ limit: 2 }, { chars: 15 }]) {
      sends.logs.mockClear();
      const result = await logs.filter({ ...QUERY, ...bound });
      expect(sends.logs).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ events: [...page.events, ...page.events], truncated: true });
    }
    sends.logs.mockClear();
    expect((await logs.filter({ ...QUERY, until: NOW })).truncated).toBe(true);
    expect(sends.logs).toHaveBeenCalledTimes(1);
  });

  it('follows empty pages (a sparse filter) only up to the page cap', async () => {
    sends.logs.mockResolvedValue({ events: [], nextToken: 'more' });
    expect(await logs.filter(QUERY)).toEqual({ events: [], truncated: true });
    expect(sends.logs).toHaveBeenCalledTimes(AWS.LOGS_MAX_PAGES);
  });

  it('one moment (start = end): asked for with a wider end, only its own events kept', async () => {
    const at = (timestamp: number) => ({ timestamp, message: 'm' });
    sends.logs.mockResolvedValueOnce({ events: [at(5), at(6)] });
    const result = await logs.filter({ ...QUERY, start: 5, end: 5 });
    expect((sends.logs.mock.calls[0][0] as FilterLogEventsCommand).input.endTime).toBe(6);
    expect(result.events).toEqual([at(5)]);
  });
});
