import { mock, type MockProxy } from 'vitest-mock-extended';
import { QueueClient } from '../../../../clients/aws/QueueClient';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { FailureReporter } from '../../../../core/FailureReporter';
import { TelegramOutage } from '../../../../core/TelegramOutage';
import type { Container } from '../../../../di/container';
import { Chat } from '../../../../services/chat/Chat';
import { GeminiSpeechBudget } from '../../../../services/voice/GeminiSpeechBudget';
import { Interactions } from '../../../../services/chat/Interactions';
import { PendingWork } from '../../../../services/chat/PendingWork';
import { PinnedStatus } from '../../../../services/chat/PinnedStatus';
import { VoiceSettings } from '../../../../services/voice/VoiceSettings';
import { BackgroundTasks } from '../../background/BackgroundTasks';
import { ClaudeSessionRunner } from '../../session/ClaudeSessionRunner';
import { GitHubBroker } from '../../isolation/GitHubBroker';
import { IsolationRunner } from '../../isolation/IsolationRunner';
import { MessageDelivery } from '../../session/MessageDelivery';
import { RateLimits } from '../../turns/RateLimits';
import { ServerHold } from '../../session/ServerHold';
import { InterruptedTask } from '../../turns/InterruptedTask';
import { TurnTracker } from '../../turns/TurnTracker';
import { SessionPersistence } from '../../session/SessionPersistence';
import { SideProjects } from '../../session/SideProjects';
import { WorkerActivity } from '../../WorkerActivity';
import { WorkerCommands } from '../../chat/WorkerCommands';
import { WorkerLane } from '../../WorkerLane';
import { WorkerPaths } from '../../session/WorkerPaths';
import { WorkerSettings } from '../../settings/WorkerSettings';
import { WorkerState } from '../../session/WorkerState';
import { WorkerStatus } from '../../chat/WorkerStatus';

/** IDLE_TIMEOUT_SECONDS of the WorkerLane tests. */
export const TEST_IDLE_SECONDS = 600;

/** The mocks of WorkerLane's dependencies the tests drive (the worker's state is a real one). */
export interface WorkerLaneMocks {
  state: WorkerState;
  limits: MockProxy<RateLimits>;
  pendingVoices: MockProxy<PendingWork>;
  queue: MockProxy<QueueClient>;
  commands: MockProxy<WorkerCommands>;
  chat: MockProxy<Chat>;
  failures: MockProxy<FailureReporter>;
  bestEffort: MockProxy<BestEffort>;
  /** The interrupted task's continuation (scheduled at the stop). */
  interrupted: MockProxy<InterruptedTask>;
  turns: MockProxy<TurnTracker>;
  persistence: MockProxy<SessionPersistence>;
  /** The side projects: nothing on its way at the stop (unless a test says so). */
  projects: MockProxy<SideProjects>;
}

/**
 * Bind WorkerLane with every dependency mocked (no plan limit, no pending voice) and return the ones tests drive.
 * `env`: more of the worker's environment (BILLED_SINCE: a server billed by the hour, ServerHold).
 */
export function bindWorkerLaneMocks(
  container: Container,
  env: Record<string, string> = {}
): WorkerLaneMocks {
  const mocks: WorkerLaneMocks = {
    state: new WorkerState(),
    limits: mock<RateLimits>(),
    pendingVoices: mock<PendingWork>(),
    queue: mock<QueueClient>(),
    commands: mock<WorkerCommands>(),
    chat: mock<Chat>(),
    failures: mock<FailureReporter>(),
    bestEffort: mock<BestEffort>(),
    interrupted: mock<InterruptedTask>(),
    turns: mock<TurnTracker>(),
    persistence: mock<SessionPersistence>(),
    projects: mock<SideProjects>(),
  };
  mocks.limits.limitedSince.mockReturnValue(null);
  mocks.pendingVoices.busy.mockReturnValue(false);
  mocks.projects.settle.mockResolvedValue(true);
  mocks.projects.busy.mockReturnValue(false);
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(RateLimits).toInstance(mocks.limits);
  container.bind(InterruptedTask).toInstance(mocks.interrupted);
  container.bind(TurnTracker).toInstance(mocks.turns);
  container.bind(PendingWork).toInstance(mocks.pendingVoices);
  container
    .bind(Config)
    .toInstance(new Config({ IDLE_TIMEOUT_SECONDS: String(TEST_IDLE_SECONDS), ...env }));
  container.bind(ServerHold).toSelf();
  container.bind(WorkerPaths).toInstance(mock<WorkerPaths>());
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(QueueClient).toInstance(mocks.queue);
  container.bind(WorkerActivity).toInstance(mock<WorkerActivity>());
  container.bind(WorkerSettings).toInstance(mock<WorkerSettings>());
  container.bind(WorkerStatus).toInstance(mock<WorkerStatus>());
  container.bind(WorkerCommands).toInstance(mocks.commands);
  container.bind(MessageDelivery).toInstance(mock<MessageDelivery>());
  container.bind(SessionPersistence).toInstance(mocks.persistence);
  container.bind(SideProjects).toInstance(mocks.projects);
  container.bind(ClaudeSessionRunner).toInstance(mock<ClaudeSessionRunner>());
  container.bind(BackgroundTasks).toInstance(mock<BackgroundTasks>());
  container.bind(GitHubBroker).toInstance(mock<GitHubBroker>());
  container.bind(IsolationRunner).toInstance(mock<IsolationRunner>());
  container.bind(PinnedStatus).toInstance(mock<PinnedStatus>());
  container.bind(Interactions).toInstance(mock<Interactions>());
  container.bind(GeminiSpeechBudget).toInstance(mock<GeminiSpeechBudget>());
  container.bind(VoiceSettings).toInstance(mock<VoiceSettings>());
  container.bind(FailureReporter).toInstance(mocks.failures);
  container.bind(TelegramOutage).toInstance(mock<TelegramOutage>());
  container.bind(BestEffort).toInstance(mocks.bestEffort);
  container.bind(WorkerLane).toSelf();
  return mocks;
}
