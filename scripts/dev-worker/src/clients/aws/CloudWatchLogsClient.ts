import { DescribeLogGroupsCommand, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { inject, injectable } from '../../di/decorators';
import { AWS } from '../../constants/aws';
import { Clock } from '../../core/Clock';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import type { LogFilter, LogFilterResult } from '../../types/state';
import { awsAttempts, awsMessage } from '../../utils/AwsErrors';
import { AwsClients } from './AwsClients';

/** CloudWatch Logs reads for the fast lane's log tools (the role allows only the project's groups). */
@injectable()
export class CloudWatchLogsClient {
  constructor(
    @inject(AwsClients) private readonly aws: AwsClients,
    @inject(Clock) private readonly clock: Clock
  ) {}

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
   * Events of one group in a time range, oldest first, all pages up to the query's bounds (events, characters, time);
   * `truncated` says the range had (or may have had) more.
   */
  public async filter(query: LogFilter): Promise<LogFilterResult> {
    const events: LogFilterResult['events'] = [];
    let chars = 0;
    let token: string | undefined;
    let pages = 0;
    try {
      do {
        pages++;
        const out = await this.aws.logs().send(
          new FilterLogEventsCommand({
            logGroupName: query.group,
            startTime: query.start,
            // CloudWatch finds nothing in a range of one moment (both ends the same), though it counts both ends
            endTime: Math.max(query.end, query.start + 1),
            ...(query.pattern ? { filterPattern: query.pattern } : {}),
            limit: Math.min(query.limit - events.length, AWS.LOGS_PAGE_EVENTS),
            nextToken: token,
          })
        );
        for (const event of out.events ?? []) {
          if ((event.timestamp ?? 0) > query.end) continue;
          events.push({ timestamp: event.timestamp ?? 0, message: event.message ?? '' });
          chars += event.message?.length ?? 0;
        }
        token = out.nextToken;
      } while (
        token &&
        events.length < query.limit &&
        chars < query.chars &&
        pages < AWS.LOGS_MAX_PAGES &&
        this.clock.now() < query.until
      );
    } catch (error) {
      throw this.wrap('filterLogEvents', error);
    }
    return { events, truncated: Boolean(token) };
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
