import { mock, type MockProxy } from 'vitest-mock-extended';
import { StateStore } from '../../../../clients/StateStore';
import { CompactCommand } from '../../../../commands/CompactCommand';
import { LanguageCommand } from '../../../../commands/LanguageCommand';
import { SettingsCommands } from '../../../../commands/SettingsCommands';
import { VoiceCommand } from '../../../../commands/VoiceCommand';
import { BestEffort } from '../../../../core/BestEffort';
import type { Container } from '../../../../di/container';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/Chat';
import { Interactions } from '../../../../services/Interactions';
import { OwnerTimeZone } from '../../../../services/OwnerTimeZone';
import { PinnedStatus } from '../../../../services/PinnedStatus';
import { ScheduledTaskStore } from '../../../../services/ScheduledTaskStore';
import { AgentsView } from '../../AgentsView';
import { BackgroundTasks } from '../../BackgroundTasks';
import { MessageDelivery } from '../../MessageDelivery';
import { RateLimits } from '../../RateLimits';
import { SavedPlans } from '../../SavedPlans';
import { ToolPermissions } from '../../ToolPermissions';
import { WorkerActivity } from '../../WorkerActivity';
import { WorkerCommands } from '../../WorkerCommands';
import { WorkerSettings } from '../../WorkerSettings';
import { WorkerState } from '../../WorkerState';
import { WorkerTimeZone } from '../../WorkerTimeZone';

/** What a WorkerCommands test works with: the real state and owner zone, everything else mocked. */
export interface WorkerCommandsMocks {
  state: WorkerState;
  zone: OwnerTimeZone;
  chat: MockProxy<Chat>;
  settings: MockProxy<WorkerSettings>;
  settingsCommands: MockProxy<SettingsCommands>;
  compact: MockProxy<CompactCommand>;
  language: MockProxy<LanguageCommand>;
  delivery: MockProxy<MessageDelivery>;
  agents: MockProxy<AgentsView>;
  plans: MockProxy<SavedPlans>;
  background: MockProxy<BackgroundTasks>;
  permissions: MockProxy<ToolPermissions>;
  timeZone: MockProxy<WorkerTimeZone>;
  limits: MockProxy<RateLimits>;
  interactions: MockProxy<Interactions>;
  voice: MockProxy<VoiceCommand>;
  pinned: MockProxy<PinnedStatus>;
  activity: MockProxy<WorkerActivity>;
  scheduled: MockProxy<ScheduledTaskStore>;
  store: MockProxy<StateStore>;
  bestEffort: MockProxy<BestEffort>;
}

/** Bind WorkerCommands with its dependencies mocked (best effort runs its action). */
export function bindWorkerCommandsMocks(container: Container): WorkerCommandsMocks {
  const mocks: WorkerCommandsMocks = {
    state: new WorkerState(),
    zone: new OwnerTimeZone(container.get(Translator)),
    chat: mock<Chat>(),
    settings: mock<WorkerSettings>(),
    settingsCommands: mock<SettingsCommands>(),
    compact: mock<CompactCommand>(),
    language: mock<LanguageCommand>(),
    delivery: mock<MessageDelivery>(),
    agents: mock<AgentsView>(),
    plans: mock<SavedPlans>(),
    background: mock<BackgroundTasks>(),
    permissions: mock<ToolPermissions>(),
    timeZone: mock<WorkerTimeZone>(),
    limits: mock<RateLimits>(),
    interactions: mock<Interactions>(),
    voice: mock<VoiceCommand>(),
    pinned: mock<PinnedStatus>(),
    activity: mock<WorkerActivity>(),
    scheduled: mock<ScheduledTaskStore>(),
    store: mock<StateStore>(),
    bestEffort: mock<BestEffort>(),
  };
  mocks.bestEffort.run.mockImplementation((_call, action) => action());
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(OwnerTimeZone).toInstance(mocks.zone);
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(WorkerSettings).toInstance(mocks.settings);
  container.bind(SettingsCommands).toInstance(mocks.settingsCommands);
  container.bind(CompactCommand).toInstance(mocks.compact);
  container.bind(LanguageCommand).toInstance(mocks.language);
  container.bind(MessageDelivery).toInstance(mocks.delivery);
  container.bind(AgentsView).toInstance(mocks.agents);
  container.bind(SavedPlans).toInstance(mocks.plans);
  container.bind(BackgroundTasks).toInstance(mocks.background);
  container.bind(ToolPermissions).toInstance(mocks.permissions);
  container.bind(WorkerTimeZone).toInstance(mocks.timeZone);
  container.bind(RateLimits).toInstance(mocks.limits);
  container.bind(Interactions).toInstance(mocks.interactions);
  container.bind(VoiceCommand).toInstance(mocks.voice);
  container.bind(PinnedStatus).toInstance(mocks.pinned);
  container.bind(WorkerActivity).toInstance(mocks.activity);
  container.bind(ScheduledTaskStore).toInstance(mocks.scheduled);
  container.bind(StateStore).toInstance(mocks.store);
  container.bind(BestEffort).toInstance(mocks.bestEffort);
  container.bind(WorkerCommands).toSelf();
  return mocks;
}
