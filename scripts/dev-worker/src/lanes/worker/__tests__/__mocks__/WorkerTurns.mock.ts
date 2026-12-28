import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { FailureReporter } from '../../../../core/FailureReporter';
import type { Container } from '../../../../di/container';
import { Chat } from '../../../../services/chat/Chat';
import { ChatLog } from '../../../../services/chat/ChatLog';
import { FinalAnswers } from '../../../../services/chat/FinalAnswers';
import { IncomingAssembler } from '../../../../services/chat/IncomingAssembler';
import { Interactions } from '../../../../services/chat/Interactions';
import { PinnedStatus } from '../../../../services/chat/PinnedStatus';
import { StepDetailsMessage } from '../../../../services/chat/StepDetailsMessage';
import { VoiceReplies } from '../../../../services/voice/VoiceReplies';
import { VoiceTriggers } from '../../../../services/voice/VoiceTriggers';
import { VoiceService } from '../../../../services/VoiceService';
import { AgentsView } from '../../background/AgentsView';
import { ClaudeInput } from '../../session/ClaudeInput';
import { MessageDelivery } from '../../session/MessageDelivery';
import { OncallNotes } from '../../chat/OncallNotes';
import { InterruptedTask } from '../../turns/InterruptedTask';
import { RateLimits } from '../../turns/RateLimits';
import { SessionPersistence } from '../../session/SessionPersistence';
import { TurnStatusMessage } from '../../turns/TurnStatusMessage';
import { TurnSteps } from '../../turns/TurnSteps';
import { TurnTracker } from '../../turns/TurnTracker';
import { WorkerActivity } from '../../WorkerActivity';
import { WorkerChat } from '../../chat/WorkerChat';
import { WorkerSettings } from '../../settings/WorkerSettings';
import { WorkerState } from '../../session/WorkerState';

/** The mocks of the worker's turn classes (MessageDelivery, TurnTracker); the state and Claude's input are real. */
export interface WorkerTurnMocks {
  state: WorkerState;
  input: ClaudeInput;
  chat: MockProxy<Chat>;
  workerChat: MockProxy<WorkerChat>;
  settings: MockProxy<WorkerSettings>;
  persistence: MockProxy<SessionPersistence>;
}

/** Bind MessageDelivery and TurnTracker with their dependencies mocked (best effort runs its action). */
export function bindWorkerTurnMocks(container: Container): WorkerTurnMocks {
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  const mocks: WorkerTurnMocks = {
    state: new WorkerState(),
    input: new ClaudeInput(),
    chat: mock<Chat>(),
    workerChat: mock<WorkerChat>(),
    settings: mock<WorkerSettings>(),
    persistence: mock<SessionPersistence>(),
  };
  mocks.state.session = mock<Query>();
  mocks.settings.currentMode.mockReturnValue('bypass');
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(ClaudeInput).toInstance(mocks.input);
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(WorkerChat).toInstance(mocks.workerChat);
  container.bind(WorkerSettings).toInstance(mocks.settings);
  container.bind(SessionPersistence).toInstance(mocks.persistence);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(Config).toInstance(new Config({}));
  for (const token of [
    RateLimits,
    InterruptedTask,
    TurnSteps,
    AgentsView,
    IncomingAssembler,
    Interactions,
    VoiceService,
    VoiceReplies,
    WorkerActivity,
    OncallNotes,
    ChatLog,
    PinnedStatus,
    FailureReporter,
    FinalAnswers,
    StepDetailsMessage,
  ])
    container.bind(token).toInstance(mock());
  container.bind(VoiceTriggers).toSelf();
  container.bind(TurnStatusMessage).toSelf();
  container.bind(TurnTracker).toSelf();
  container.bind(MessageDelivery).toSelf();
  return mocks;
}
