import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { FailureReporter } from '../../../../core/FailureReporter';
import type { Container } from '../../../../di/container';
import { Chat } from '../../../../services/Chat';
import { ChatLog } from '../../../../services/ChatLog';
import { FinalAnswers } from '../../../../services/FinalAnswers';
import { IncomingAssembler } from '../../../../services/IncomingAssembler';
import { Interactions } from '../../../../services/Interactions';
import { PinnedStatus } from '../../../../services/PinnedStatus';
import { VoiceReplies } from '../../../../services/VoiceReplies';
import { VoiceService } from '../../../../services/VoiceService';
import { AgentsView } from '../../AgentsView';
import { ClaudeInput } from '../../ClaudeInput';
import { MessageDelivery } from '../../MessageDelivery';
import { OncallNotes } from '../../OncallNotes';
import { RateLimits } from '../../RateLimits';
import { SessionPersistence } from '../../SessionPersistence';
import { TurnTracker } from '../../TurnTracker';
import { WorkerActivity } from '../../WorkerActivity';
import { WorkerChat } from '../../WorkerChat';
import { WorkerSettings } from '../../WorkerSettings';
import { WorkerState } from '../../WorkerState';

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
  ])
    container.bind(token).toInstance(mock());
  container.bind(TurnTracker).toSelf();
  container.bind(MessageDelivery).toSelf();
  return mocks;
}
