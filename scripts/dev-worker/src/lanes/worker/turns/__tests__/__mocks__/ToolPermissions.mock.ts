import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../../../core/BestEffort';
import type { Container } from '../../../../../di/container';
import { Chat } from '../../../../../services/chat/Chat';
import { Interactions } from '../../../../../services/chat/Interactions';
import { IsolationRunner } from '../../../isolation/IsolationRunner';
import { ToolPermissions } from '../../ToolPermissions';
import type { WorkerPaths } from '../../../session/WorkerPaths';
import { WorkerSettings } from '../../../settings/WorkerSettings';
import { WorkerState } from '../../../session/WorkerState';
import { bindWorkerPaths } from '../../../__tests__/__mocks__/WorkerPaths.mock';

/** What a ToolPermissions test works with: the real state and paths (a temporary home), the rest mocked. */
export interface ToolPermissionsMocks {
  state: WorkerState;
  paths: WorkerPaths;
  settings: MockProxy<WorkerSettings>;
  isolation: MockProxy<IsolationRunner>;
  interactions: MockProxy<Interactions>;
  chat: MockProxy<Chat>;
  bestEffort: MockProxy<BestEffort>;
}

/** Bind ToolPermissions with its dependencies (best effort runs its action). */
export function bindToolPermissions(container: Container): ToolPermissionsMocks {
  const mocks: ToolPermissionsMocks = {
    state: new WorkerState(),
    paths: bindWorkerPaths(container),
    settings: mock<WorkerSettings>(),
    isolation: mock<IsolationRunner>(),
    interactions: mock<Interactions>(),
    chat: mock<Chat>(),
    bestEffort: mock<BestEffort>(),
  };
  mocks.bestEffort.run.mockImplementation((_call, action) => action());
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(WorkerSettings).toInstance(mocks.settings);
  container.bind(IsolationRunner).toInstance(mocks.isolation);
  container.bind(Interactions).toInstance(mocks.interactions);
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(BestEffort).toInstance(mocks.bestEffort);
  container.bind(ToolPermissions).toSelf();
  return mocks;
}
