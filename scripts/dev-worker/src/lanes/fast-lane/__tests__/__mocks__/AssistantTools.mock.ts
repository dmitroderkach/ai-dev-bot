import { createTranslator } from '../../../../test-utils/translator';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AwsClients } from '../../../../clients/aws/AwsClients';
import { CloudWatchLogsClient } from '../../../../clients/aws/CloudWatchLogsClient';
import { StateStore } from '../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../core/BestEffort';
import { Clock } from '../../../../core/Clock';
import { Config } from '../../../../core/Config';
import type { Container } from '../../../../di/container';
import { Chat } from '../../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { ProjectStore } from '../../../../services/projects/ProjectStore';
import { ScheduledTaskStore } from '../../../../services/schedule/ScheduledTaskStore';
import { SeriesConfirmations } from '../../../../services/schedule/SeriesConfirmations';
import { TaintGate } from '../../../../services/TaintGate';
import { MemoryS3 } from '../../../../test-utils/MemoryS3';
import { AssistantTools } from '../../AssistantTools';
import { FastLaneState } from '../../session/FastLaneState';
import { FastLaneGitHub } from '../../tools/FastLaneGitHub';
import { GitHubTools } from '../../tools/GitHubTools';
import { HandOverService } from '../../tools/HandOverService';
import { ScheduleTools } from '../../tools/ScheduleTools';

/** GitHub as the tests answer it: a path → the parsed JSON (or text for a job log). */
export type GitHubAnswer = (path: string) => unknown;

/** What a tools test works with. */
export interface ToolsFixture {
  bucket: MemoryS3;
  github: MockProxy<FastLaneGitHub>;
  githubCalls: string[];
  logs: MockProxy<CloudWatchLogsClient>;
  handOver: MockProxy<HandOverService>;
  taint: MockProxy<TaintGate>;
  chat: MockProxy<Chat>;
  zone: OwnerTimeZone;
  state: FastLaneState;
}

/**
 * Bind AssistantTools, GitHubTools and ScheduleTools on an in-memory state bucket (the real StateStore, ScheduledTaskStore and SeriesConfirmations
 * over it) with GitHub, CloudWatch Logs, the hand-over, the taint gate and the chat as mocks.
 */
export function bindToolsFixture(
  container: Container,
  objects: Record<string, string> = {},
  answer: GitHubAnswer = () => ({})
): ToolsFixture {
  const bucket = new MemoryS3(objects);
  const aws = mock<AwsClients>();
  aws.s3.mockReturnValue(bucket as never);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  const githubCalls: string[] = [];
  const fixture: ToolsFixture = {
    bucket,
    github: mock<FastLaneGitHub>(),
    githubCalls,
    logs: mock<CloudWatchLogsClient>(),
    handOver: mock<HandOverService>(),
    taint: mock<TaintGate>(),
    chat: mock<Chat>(),
    zone: new OwnerTimeZone(createTranslator()),
    state: new FastLaneState(),
  };
  fixture.github.getJson.mockImplementation(async (path: string) => {
    githubCalls.push(path);
    return answer(path) as never;
  });
  fixture.github.getText.mockImplementation(async (path: string) => {
    githubCalls.push(path);
    return answer(path) as never;
  });
  fixture.github.getRaw.mockImplementation(async (path: string) => {
    githubCalls.push(`raw ${path}`);
    return answer(`raw ${path}`) as never;
  });
  fixture.taint.tainted.mockReturnValue(false);
  container.bind(Config).toInstance(new Config({ STATE_BUCKET: 'bucket' }));
  container.bind(AwsClients).toInstance(aws);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(Clock).toSelf();
  container.bind(StateStore).toSelf();
  container.bind(ScheduledTaskStore).toSelf();
  container.bind(SeriesConfirmations).toSelf();
  container.bind(Chat).toInstance(fixture.chat);
  container.bind(FastLaneGitHub).toInstance(fixture.github);
  container.bind(CloudWatchLogsClient).toInstance(fixture.logs);
  container.bind(HandOverService).toInstance(fixture.handOver);
  container.bind(TaintGate).toInstance(fixture.taint);
  container.bind(FastLaneState).toInstance(fixture.state);
  container.bind(OwnerTimeZone).toInstance(fixture.zone);
  container.bind(ProjectStore).toSelf();
  container.bind(AssistantTools).toSelf();
  container.bind(GitHubTools).toSelf();
  container.bind(ScheduleTools).toSelf();
  return fixture;
}
