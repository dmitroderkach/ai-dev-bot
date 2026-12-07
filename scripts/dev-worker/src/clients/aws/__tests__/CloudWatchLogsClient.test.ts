import { beforeEach, describe, expect, it } from 'vitest';
import { FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CloudWatchLogsClient } from '../CloudWatchLogsClient';
import { AwsClients } from '../AwsClients';
import { AWS } from '../../../constants/aws';
import { createTestContainer } from '../../../test-utils';
import { createAwsClientsMock, type AwsSends } from './__mocks__/AwsClients.mock';

const QUERY = { group: '/aws/lambda/x', start: 1, end: 2, pattern: 'ERROR', limit: 10 };

describe('CloudWatchLogsClient', () => {
  let logs: CloudWatchLogsClient;
  let sends: AwsSends;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    container.bind(CloudWatchLogsClient).toSelf();
    logs = container.get<CloudWatchLogsClient>(CloudWatchLogsClient);
  });

  it('lists every page of log groups', async () => {
    sends.logs
      .mockResolvedValueOnce({ logGroups: [{ logGroupName: 'a' }], nextToken: 't' })
      .mockResolvedValueOnce({ logGroups: [{ logGroupName: 'b' }] });
    await expect(logs.groups('/aws/')).resolves.toEqual(['a', 'b']);
  });

  it('asks for a bounded number of events and says when the range had more', async () => {
    const events = Array.from({ length: AWS.LOGS_MIN_EVENTS }, (_, i) => ({
      timestamp: i,
      message: `m${i}`,
    }));
    sends.logs.mockResolvedValueOnce({ events, nextToken: 'more' });
    const result = await logs.filter({ ...QUERY, limit: 1 });
    expect((sends.logs.mock.calls[0][0] as FilterLogEventsCommand).input).toMatchObject({
      logGroupName: QUERY.group,
      filterPattern: 'ERROR',
      limit: AWS.LOGS_MIN_EVENTS,
    });
    expect(result.events).toHaveLength(AWS.LOGS_MIN_EVENTS);
    expect(result.truncated).toBe(true);
    expect(sends.logs).toHaveBeenCalledTimes(1);
  });

  it('follows empty pages only up to the page cap', async () => {
    sends.logs.mockResolvedValue({ events: [], nextToken: 'more' });
    const result = await logs.filter(QUERY);
    expect(sends.logs).toHaveBeenCalledTimes(AWS.LOGS_MAX_PAGES);
    expect(result).toEqual({ events: [], truncated: true });
  });

  it('caps a large limit', async () => {
    sends.logs.mockResolvedValueOnce({ events: [] });
    await logs.filter({ ...QUERY, limit: AWS.LOGS_MAX_EVENTS });
    expect((sends.logs.mock.calls[0][0] as FilterLogEventsCommand).input.limit).toBe(
      AWS.LOGS_MAX_EVENTS
    );
  });
});
