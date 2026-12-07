import { mock, type MockProxy } from 'vitest-mock-extended';
import { AwsClients } from '../../../../../clients/aws/AwsClients';
import { StateStore } from '../../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../../core/BestEffort';
import { Config } from '../../../../../core/Config';
import { FailureReporter } from '../../../../../core/FailureReporter';
import type { Container } from '../../../../../di/container';
import { Chat } from '../../../../../services/chat/Chat';
import { ClaudeLimitText } from '../../../../../services/chat/ClaudeLimitText';
import { OwnerTimeZone } from '../../../../../services/chat/OwnerTimeZone';
import { ClaudeTokenIdentity } from '../../../../../services/limits/ClaudeTokenIdentity';
import { LimitContinuationStore } from '../../../../../services/limits/LimitContinuationStore';
import { ScheduledTaskStore } from '../../../../../services/schedule/ScheduledTaskStore';
import { MemoryS3 } from '../../../../../test-utils/MemoryS3';
import type { CancelOutcome } from '../../../../../types/limits';
import { InterruptedTask } from '../../InterruptedTask';
import { RateLimits } from '../../RateLimits';
import { WorkerState } from '../../../session/WorkerState';

/** What an InterruptedTask test works with: the bucket (in memory), the chat, the limits and the state. */
export interface InterruptedTaskMocks {
  bucket: MemoryS3;
  state: WorkerState;
  chat: MockProxy<Chat>;
  limits: MockProxy<RateLimits>;
  failures: MockProxy<FailureReporter>;
}

/**
 * The fast lane's "✖️ Don't continue" as it reaches the shared record (lanes/fast-lane/session/LimitGate): the
 * continuation cancelled, then the scheduled task whose id it found there removed. Returns the outcome.
 */
export async function pressDontContinue(
  store: LimitContinuationStore,
  resetsAt: number
): Promise<CancelOutcome['outcome']> {
  const result = await store.cancel(resetsAt);
  if (result.outcome === 'cancelled' && result.record.taskId)
    await store.removeTask(result.record.taskId);
  return result.outcome;
}

/**
 * Bind InterruptedTask on an in-memory state bucket (the continuation record and the scheduled tasks written for real;
 * `bucket`: another run's, to start a new run on it), the real limit texts, and the chat, the rate limits and the
 * failure reporter as mocks (best effort runs its action).
 */
export function bindInterruptedTaskMocks(
  container: Container,
  env: Record<string, string> = {},
  bucket: MemoryS3 = new MemoryS3()
): InterruptedTaskMocks {
  const mocks: InterruptedTaskMocks = {
    bucket,
    state: new WorkerState(),
    chat: mock<Chat>(),
    limits: mock<RateLimits>(),
    failures: mock<FailureReporter>(),
  };
  const aws = mock<AwsClients>();
  aws.s3.mockReturnValue(mocks.bucket as never);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  mocks.chat.say.mockResolvedValue({ message_id: 1 });
  mocks.limits.sleepNotice.mockReturnValue('');
  container.bind(Config).toInstance(
    new Config({
      STATE_BUCKET: 'bucket',
      ...env,
    })
  );
  container.bind(AwsClients).toInstance(aws);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(StateStore).toSelf();
  container.bind(ClaudeTokenIdentity).toSelf();
  container.bind(LimitContinuationStore).toSelf();
  container.bind(ScheduledTaskStore).toSelf();
  container.bind(OwnerTimeZone).toSelf();
  container.bind(ClaudeLimitText).toSelf();
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(RateLimits).toInstance(mocks.limits);
  container.bind(FailureReporter).toInstance(mocks.failures);
  container.bind(InterruptedTask).toSelf();
  return mocks;
}
