import { mock, type MockProxy } from 'vitest-mock-extended';
import { StateStore } from '../../../../../clients/aws/StateStore';
import { CompactCommand } from '../../../../../commands/CompactCommand';
import { LanguageCommand } from '../../../../../commands/LanguageCommand';
import { ProjectsCommand } from '../../../../../commands/ProjectsCommand';
import { SettingsCommands } from '../../../../../commands/SettingsCommands';
import { StepDetailsCommand } from '../../../../../commands/StepDetailsCommand';
import { VoiceCommand } from '../../../../../commands/VoiceCommand';
import { BestEffort } from '../../../../../core/BestEffort';
import type { Container } from '../../../../../di/container';
import { Translator } from '../../../../../i18n/Translator';
import { Chat } from '../../../../../services/chat/Chat';
import { Interactions } from '../../../../../services/chat/Interactions';
import { OwnerTimeZone } from '../../../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../../../services/chat/PinnedStatus';
import { LimitCancelButton } from '../../../../../services/limits/LimitCancelButton';
import { ScheduledTaskStore } from '../../../../../services/schedule/ScheduledTaskStore';
import { AgentsView } from '../../../background/AgentsView';
import { BackgroundTasks } from '../../../background/BackgroundTasks';
import { ClaudeSessionRunner } from '../../../session/ClaudeSessionRunner';
import { MessageDelivery } from '../../../session/MessageDelivery';
import { RateLimits } from '../../../turns/RateLimits';
import { SavedPlans } from '../../SavedPlans';
import { ToolPermissions } from '../../../turns/ToolPermissions';
import { TurnStatusMessage } from '../../../turns/TurnStatusMessage';
import { WorkerActivity } from '../../../WorkerActivity';
import { WorkerCommands } from '../../WorkerCommands';
import { WorkerSettings } from '../../../settings/WorkerSettings';
import { WorkerState } from '../../../session/WorkerState';
import { WorkerTimeZone } from '../../../settings/WorkerTimeZone';
import { SimulatedLimit } from '../../../session/SimulatedLimit';

/** What a WorkerCommands test works with: the real state and owner zone, everything else mocked. */
export interface WorkerCommandsMocks {
  state: WorkerState;
  zone: OwnerTimeZone;
  chat: MockProxy<Chat>;
  settings: MockProxy<WorkerSettings>;
  session: MockProxy<ClaudeSessionRunner>;
  settingsCommands: MockProxy<SettingsCommands>;
  compact: MockProxy<CompactCommand>;
  language: MockProxy<LanguageCommand>;
  delivery: MockProxy<MessageDelivery>;
  agents: MockProxy<AgentsView>;
  plans: MockProxy<SavedPlans>;
  projects: MockProxy<ProjectsCommand>;
  background: MockProxy<BackgroundTasks>;
  permissions: MockProxy<ToolPermissions>;
  timeZone: MockProxy<WorkerTimeZone>;
  limits: MockProxy<RateLimits>;
  interactions: MockProxy<Interactions>;
  voice: MockProxy<VoiceCommand>;
  pinned: MockProxy<PinnedStatus>;
  activity: MockProxy<WorkerActivity>;
  scheduled: MockProxy<ScheduledTaskStore>;
  limitCancel: MockProxy<LimitCancelButton>;
  /** The running turn's status message: no press is its own (unless a test says so). */
  turnStatus: MockProxy<TurnStatusMessage>;
  stepDetails: MockProxy<StepDetailsCommand>;
  store: MockProxy<StateStore>;
  bestEffort: MockProxy<BestEffort>;
  /** /simlimit (enabled: the template's own stack). */
  simulated: MockProxy<SimulatedLimit>;
}

/** Bind WorkerCommands with its dependencies mocked (best effort runs its action). */
export function bindWorkerCommandsMocks(
  container: Container,
  { simulation = false }: { simulation?: boolean } = {}
): WorkerCommandsMocks {
  const mocks: WorkerCommandsMocks = {
    state: new WorkerState(),
    zone: new OwnerTimeZone(container.get(Translator)),
    chat: mock<Chat>(),
    settings: mock<WorkerSettings>(),
    session: mock<ClaudeSessionRunner>(),
    settingsCommands: mock<SettingsCommands>(),
    compact: mock<CompactCommand>(),
    language: mock<LanguageCommand>(),
    delivery: mock<MessageDelivery>(),
    agents: mock<AgentsView>(),
    plans: mock<SavedPlans>(),
    projects: mock<ProjectsCommand>(),
    background: mock<BackgroundTasks>(),
    permissions: mock<ToolPermissions>(),
    timeZone: mock<WorkerTimeZone>(),
    limits: mock<RateLimits>(),
    interactions: mock<Interactions>(),
    voice: mock<VoiceCommand>(),
    pinned: mock<PinnedStatus>(),
    activity: mock<WorkerActivity>(),
    scheduled: mock<ScheduledTaskStore>(),
    limitCancel: mock<LimitCancelButton>(),
    turnStatus: mock<TurnStatusMessage>(),
    stepDetails: mock<StepDetailsCommand>(),
    store: mock<StateStore>(),
    bestEffort: mock<BestEffort>(),
    simulated: mock<SimulatedLimit>({ enabled: simulation }),
  };
  mocks.bestEffort.run.mockImplementation((_call, action) => action());
  container.bind(WorkerState).toInstance(mocks.state);
  container.bind(ClaudeSessionRunner).toInstance(mocks.session);
  container.bind(OwnerTimeZone).toInstance(mocks.zone);
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(WorkerSettings).toInstance(mocks.settings);
  container.bind(SettingsCommands).toInstance(mocks.settingsCommands);
  container.bind(CompactCommand).toInstance(mocks.compact);
  container.bind(LanguageCommand).toInstance(mocks.language);
  container.bind(MessageDelivery).toInstance(mocks.delivery);
  container.bind(AgentsView).toInstance(mocks.agents);
  container.bind(SavedPlans).toInstance(mocks.plans);
  container.bind(ProjectsCommand).toInstance(mocks.projects);
  container.bind(BackgroundTasks).toInstance(mocks.background);
  container.bind(ToolPermissions).toInstance(mocks.permissions);
  container.bind(WorkerTimeZone).toInstance(mocks.timeZone);
  container.bind(RateLimits).toInstance(mocks.limits);
  container.bind(Interactions).toInstance(mocks.interactions);
  container.bind(VoiceCommand).toInstance(mocks.voice);
  container.bind(PinnedStatus).toInstance(mocks.pinned);
  container.bind(WorkerActivity).toInstance(mocks.activity);
  container.bind(ScheduledTaskStore).toInstance(mocks.scheduled);
  container.bind(LimitCancelButton).toInstance(mocks.limitCancel);
  mocks.turnStatus.onButton.mockResolvedValue(false);
  container.bind(TurnStatusMessage).toInstance(mocks.turnStatus);
  container.bind(StepDetailsCommand).toInstance(mocks.stepDetails);
  container.bind(StateStore).toInstance(mocks.store);
  container.bind(BestEffort).toInstance(mocks.bestEffort);
  container.bind(SimulatedLimit).toInstance(mocks.simulated);
  container.bind(WorkerCommands).toSelf();
  return mocks;
}
