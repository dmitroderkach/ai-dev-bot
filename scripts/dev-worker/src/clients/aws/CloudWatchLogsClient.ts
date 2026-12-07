import { DescribeLogGroupsCommand, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { inject, injectable } from '../../di/decorators';
import { AWS } from '../../constants/aws';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import type { LogFilter, LogFilterResult } from '../../types/state';
import { awsAttempts, awsMessage } from '../../utils/AwsErrors';
import { AwsClients } from './AwsClients';

/** CloudWatch Logs reads for the fast lane's log tools (the role allows only the project's groups). */
@injectable()
export class CloudWatchLogsClient {
  constructor(@inject(AwsClients) private readonly aws: AwsClients) {}

  /** Log group names with a prefix (all pages). */
  public async groups(prefix: string): Promise<string[]> {
    const names: string[] = [];
    let token: string | undefined;
    try {
      do {
        const out = await this.aws
          .logs()
          .send(new DescribeLogGroupsCommand({ logGroupNamePrefix: prefix, nextToken: token }));
        for (const group of out.logGroups ?? [])
          if (group.logGroupName) names.push(group.logGroupName);
        token = out.nextToken;
      } while (token);
    } catch (error) {
      throw this.wrap('describeLogGroups', error);
    }
    return names;
  }

  /**
   * Events of one group in a time range, oldest first, in one bounded query (LOGS_FETCH_FACTOR × limit events, within
   * LOGS_MIN_EVENTS..LOGS_MAX_EVENTS, at most LOGS_MAX_PAGES pages); `truncated` says the range had more.
   */
  public async filter(query: LogFilter): Promise<LogFilterResult> {
    const wanted = Math.min(
      Math.max(query.limit * AWS.LOGS_FETCH_FACTOR, AWS.LOGS_MIN_EVENTS),
      AWS.LOGS_MAX_EVENTS
    );
    const events: LogFilterResult['events'] = [];
    let token: string | undefined;
    let pages = 0;
    try {
      do {
        pages++;
        const out = await this.aws.logs().send(
          new FilterLogEventsCommand({
            logGroupName: query.group,
            startTime: query.start,
            endTime: query.end,
            ...(query.pattern ? { filterPattern: query.pattern } : {}),
            limit: wanted - events.length,
            nextToken: token,
          })
        );
        for (const event of out.events ?? [])
          events.push({ timestamp: event.timestamp ?? 0, message: event.message ?? '' });
        token = out.nextToken;
      } while (token && events.length < wanted && pages < AWS.LOGS_MAX_PAGES);
    } catch (error) {
      throw this.wrap('filterLogEvents', error);
    }
    return { events: events.slice(0, wanted), truncated: Boolean(token) };
  }

  private wrap(operation: string, error: unknown): ExternalServiceError {
    return new ExternalServiceError(
      `CloudWatch Logs ${operation}: ${awsMessage(error)}`,
      'CloudWatchLogs',
      operation,
      awsAttempts(error),
      error
    );
  }
}
