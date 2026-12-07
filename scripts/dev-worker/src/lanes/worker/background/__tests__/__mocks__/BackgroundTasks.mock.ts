import { mock, type MockProxy } from 'vitest-mock-extended';
import { AwsClients } from '../../../../../clients/aws/AwsClients';
import { StateStore } from '../../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../../core/BestEffort';
import { Config } from '../../../../../core/Config';
import type { Logger } from '../../../../../core/Logger';
import { LoggerFactory } from '../../../../../core/LoggerFactory';
import type { Container } from '../../../../../di/container';
import { Chat } from '../../../../../services/chat/Chat';
import { Interactions } from '../../../../../services/chat/Interactions';
import { OwnerTimeZone } from '../../../../../services/chat/OwnerTimeZone';
import { createMockLogger, createMockLoggerFactory } from '../../../../../test-utils';
import { MemoryS3 } from '../../../../../test-utils/MemoryS3';
import { BackgroundTasks } from '../../BackgroundTasks';
import { ClaudeInput } from '../../../session/ClaudeInput';
import { TurnTracker } from '../../../turns/TurnTracker';
import { WorkerActivity } from '../../../WorkerActivity';
import { WorkerState } from '../../../session/WorkerState';

/** The test's state bucket name. */
export const TEST_BUCKET = 'state-bucket';

/** What a BackgroundTasks test works with: the real state over an in-memory bucket, the rest mocked. */
export interface BackgroundTasksMocks {
  state: WorkerState;
  bucket: MemoryS3;
  chat: MockProxy<Chat>;
  interactions: MockProxy<Interactions>;
  activity: MockProxy<WorkerActivity>;
  input: MockProxy<ClaudeInput>;
  turns: MockProxy<TurnTracker>;
  bestEffort: MockProxy<BestEffort>;
  logger: MockProxy<Logger>;
}

/**
 * The state bucket (a real StateStore over an in-memory S3 holding `objects`, JSON values as text) with best effort
 * running its action.
 */
export function bindMemoryStateStore(
  container: Container,
  objects: Record<string, unknown> = {}
): { bucket: MemoryS3; bestEffort: MockProxy<BestEffort> } {
  const bucket = new MemoryS3(
    Object.fromEntries(
      Object.entries(objects).map(([key, value]) => [
        key,
        typeof value === 'string' ? value : JSON.stringify(value),
      ])
    )
  );
  const aws = mock<AwsClients>();
  aws.s3.mockReturnValue(bucket as never);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  container.bind(Config).toInstance(new Config({ STATE_BUCKET: TEST_BUCKET }));
  container.bind(AwsClients).toInstance(aws);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(StateStore).toSelf();
  return { bucket, bestEffort };
}

/** Bind BackgroundTasks with its dependencies (the bucket holds `objects`). */
export function bindBackgroundTasks(
  container: Container,
  objects: Record<string, unknown> = {}
): BackgroundTasksMocks {
  const { bucket, bestEffort } = bindMemoryStateStore(container, objects);
  const logger = createMockLogger();
  const mocks: BackgroundTasksMocks = {
    state: new WorkerState(),
    bucket,
    chat: mock<Chat>(),
    interactions: mock<Interactions>(),
    activity: mock<WorkerActivity>(),
    input: mock<ClaudeInput>(),
    turns: mock<TurnTracker>(),
    bestEffort,
    logger,
  };
  container.bind(LoggerFactory).toInstance(createMockLoggerFactory(logger));
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(Interactions).toInstance(mocks.interactions);
  container.bind(OwnerTimeZone).toSelf();
  container.bind(WorkerActivity).toInstance(mocks.activity);
  container.bind(ClaudeInput).toInstance(mocks.input);
  container.bind(TurnTracker).toInstance(mocks.turns);
  container.bind(BackgroundTasks).toSelf();
  return mocks;
}
