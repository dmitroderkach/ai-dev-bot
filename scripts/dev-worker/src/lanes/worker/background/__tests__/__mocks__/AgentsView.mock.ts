import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../../../core/BestEffort';
import { Clock } from '../../../../../core/Clock';
import { Config } from '../../../../../core/Config';
import type { Logger } from '../../../../../core/Logger';
import { LoggerFactory } from '../../../../../core/LoggerFactory';
import type { Container } from '../../../../../di/container';
import { Chat } from '../../../../../services/chat/Chat';
import { FinalAnswers } from '../../../../../services/chat/FinalAnswers';
import { createMockLogger, createMockLoggerFactory } from '../../../../../test-utils';
import type { TelegramMessage } from '../../../../../types/telegram';
import { AgentMessages } from '../../AgentMessages';
import { AgentsView } from '../../AgentsView';
import { IsolationRunner } from '../../../isolation/IsolationRunner';
import { WorkerActivity } from '../../../WorkerActivity';
import { WorkerPaths } from '../../../session/WorkerPaths';
import { WorkerState } from '../../../session/WorkerState';
import { StepRecorder } from '../../../turns/StepRecorder';

/** Claude's home and the working copy in the test's paths. */
export const AGENTS_HOME = '/home/claude';
export const AGENTS_REPO_DIR = '/home/claude/project';
/** The message id of the first message with steps (`chat.sayRich`, or `chat.call('sendMessage')` as plain text). */
export const FIRST_CALL_MESSAGE_ID = 500;

/** What an AgentsView test works with: the real state, the rest mocked. */
export interface AgentsViewMocks {
  state: WorkerState;
  chat: MockProxy<Chat>;
  isolation: MockProxy<IsolationRunner>;
  activity: MockProxy<WorkerActivity>;
  bestEffort: MockProxy<BestEffort>;
  /** Held answers go through it (sent at once here). */
  answers: MockProxy<FinalAnswers>;
  logger: MockProxy<Logger>;
  /** The promises of the best-effort calls so far (await them for the work they started). */
  runs: Promise<unknown>[];
}

/**
 * Bind AgentsView and what it sends its view with (AgentMessages, StepRecorder: the real ones, with the environment
 * `env`), their dependencies mocked: best effort runs its action, the chat takes everything and returns message ids.
 */
export function bindAgentsView(
  container: Container,
  env: Record<string, string> = {}
): AgentsViewMocks {
  const logger = createMockLogger();
  const mocks: AgentsViewMocks = {
    state: new WorkerState(),
    chat: mock<Chat>(),
    isolation: mock<IsolationRunner>(),
    activity: mock<WorkerActivity>(),
    bestEffort: mock<BestEffort>(),
    answers: mock<FinalAnswers>(),
    logger,
    runs: [],
  };
  mocks.bestEffort.run.mockImplementation((_call, action) => {
    const run = action();
    mocks.runs.push(run);
    return run;
  });
  mocks.answers.deliver.mockImplementation((_text, send) => send());
  let nextId = FIRST_CALL_MESSAGE_ID;
  const sent = async (): Promise<TelegramMessage> =>
    mock<TelegramMessage>({ message_id: nextId++ });
  mocks.chat.call.mockImplementation(sent);
  mocks.chat.sayRich.mockImplementation(sent);
  mocks.chat.edit.mockResolvedValue(true);
  mocks.chat.editRich.mockResolvedValue(true);
  container.bind(LoggerFactory).toInstance(createMockLoggerFactory(logger));
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(IsolationRunner).toInstance(mocks.isolation);
  container
    .bind(WorkerPaths)
    .toInstance(mock<WorkerPaths>({ home: AGENTS_HOME, repoDir: AGENTS_REPO_DIR }));
  container.bind(WorkerActivity).toInstance(mocks.activity);
  container.bind(BestEffort).toInstance(mocks.bestEffort);
  container.bind(Clock).toSelf();
  container.bind(FinalAnswers).toInstance(mocks.answers);
  container.bind(Config).toInstance(new Config(env));
  container.bind(StepRecorder).toSelf();
  container.bind(AgentMessages).toSelf();
  container.bind(AgentsView).toSelf();
  return mocks;
}
