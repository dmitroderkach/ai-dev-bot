import { mock, type MockProxy } from 'vitest-mock-extended';
import { AWS_CLI, S3TreeSync } from '../../../../../clients/aws/S3TreeSync';
import { StateStore } from '../../../../../clients/aws/StateStore';
import type { Logger } from '../../../../../core/Logger';
import { LoggerFactory } from '../../../../../core/LoggerFactory';
import type { Container } from '../../../../../di/container';
import { PinnedStatus } from '../../../../../services/chat/PinnedStatus';
import { IsolationRunner } from '../../../isolation/IsolationRunner';
import { SessionPersistence } from '../../SessionPersistence';
import { SideProjects } from '../../SideProjects';
import type { WorkerPaths } from '../../WorkerPaths';
import { WorkerState } from '../../WorkerState';
import { bindWorkerPaths } from '../../../__tests__/__mocks__/WorkerPaths.mock';
import { createMockLogger, createMockLoggerFactory } from '../../../../../test-utils';

/** What a SessionPersistence test works with: the real state and paths (a temporary home), the rest mocked. */
export interface SessionPersistenceMocks {
  state: WorkerState;
  paths: WorkerPaths;
  isolation: MockProxy<IsolationRunner>;
  store: MockProxy<StateStore>;
  pinned: MockProxy<PinnedStatus>;
  projects: MockProxy<SideProjects>;
  logger: MockProxy<Logger>;
}

/** Bind SessionPersistence with its dependencies; the shell and the AWS CLI resolve with no output. */
export function bindSessionPersistence(container: Container): SessionPersistenceMocks {
  const mocks: SessionPersistenceMocks = {
    state: new WorkerState(),
    paths: bindWorkerPaths(container),
    isolation: mock<IsolationRunner>(),
    store: mock<StateStore>(),
    pinned: mock<PinnedStatus>(),
    projects: mock<SideProjects>(),
    logger: createMockLogger(),
  };
  container.bind(LoggerFactory).toInstance(createMockLoggerFactory(mocks.logger));
  mocks.isolation.claudeSh.mockResolvedValue('');
  mocks.isolation.awsClaude.mockResolvedValue('');
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(IsolationRunner).toInstance(mocks.isolation);
  container.bind(StateStore).toInstance(mocks.store);
  container.bind(PinnedStatus).toInstance(mocks.pinned);
  container.bind(SideProjects).toInstance(mocks.projects);
  // The real sync over the mocked CLI: the tests see the commands
  container.bind(AWS_CLI).toInstance({
    run: (...args: string[]) => mocks.isolation.awsClaude(...args),
  });
  container.bind(S3TreeSync).toSelf();
  container.bind(SessionPersistence).toSelf();
  return mocks;
}

/** The AWS CLI calls of a test whose first two arguments are these (e.g. 's3', 'sync'). */
export function awsCalls(mocks: SessionPersistenceMocks, ...head: string[]): string[][] {
  return mocks.isolation.awsClaude.mock.calls.filter((args) =>
    head.every((part, index) => args[index] === part)
  );
}

/** The shell commands of a test as Claude's user, by command name. */
export function shellCalls(mocks: SessionPersistenceMocks, command: string): string[][] {
  return mocks.isolation.claudeSh.mock.calls
    .filter(([cmd]) => cmd === command)
    .map(([, args]) => args);
}
