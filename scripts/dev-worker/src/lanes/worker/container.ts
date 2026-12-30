import { join } from 'node:path';
import type { Environment } from '../../types/environment';
import { bindClients } from '../../di/client-bindings';
import type { Container } from '../../di/container';
import { createCoreContainer } from '../../di/container-config';
import { bindSharedChatServices } from '../../di/shared-bindings';
import { Chat } from '../../services/chat/Chat';
import { VoiceService } from '../../services/VoiceService';
import { claudeHome } from '../../utils/Isolation';
import { AgentMessages } from './background/AgentMessages';
import { AgentsView } from './background/AgentsView';
import { BackgroundTasks } from './background/BackgroundTasks';
import { ClaudeInput } from './session/ClaudeInput';
import { ClaudeSessionRunner } from './session/ClaudeSessionRunner';
import { GitHubBroker } from './isolation/GitHubBroker';
import { ServerHold } from './session/ServerHold';
import { IsolationRunner } from './isolation/IsolationRunner';
import { MessageDelivery } from './session/MessageDelivery';
import { OncallNotes } from './chat/OncallNotes';
import { AWS_CLI, S3TreeSync, type AwsCli } from '../../clients/aws/S3TreeSync';
import { InterruptedTask } from './turns/InterruptedTask';
import { RateLimits } from './turns/RateLimits';
import { SavedPlans } from './chat/SavedPlans';
import { SessionPersistence } from './session/SessionPersistence';
import { SideProjects } from './session/SideProjects';
import { SimulatedLimit } from './session/SimulatedLimit';
import { ToolPermissions } from './turns/ToolPermissions';
import { StepRecorder } from './turns/StepRecorder';
import { TurnStatusMessage } from './turns/TurnStatusMessage';
import { TurnSteps } from './turns/TurnSteps';
import { TurnTracker } from './turns/TurnTracker';
import { WorkerActivity } from './WorkerActivity';
import { WorkerChat } from './chat/WorkerChat';
import { WorkerCommands } from './chat/WorkerCommands';
import { WorkerLane } from './WorkerLane';
import { WorkerPaths } from './session/WorkerPaths';
import { WorkerSettings } from './settings/WorkerSettings';
import { WorkerState } from './session/WorkerState';
import { WorkerStatus } from './chat/WorkerStatus';
import { WorkerTimeZone } from './settings/WorkerTimeZone';
import { WorkerVoiceService } from './chat/WorkerVoiceService';

/** The environment of the worker's clients: the process's, and the inbox in Claude's home for downloaded files. */
export function workerEnvironment(base: Environment): Environment {
  return { ...base, CHAT_INBOX_DIR: join(claudeHome(), 'inbox') };
}

/**
 * The worker's composition root: the core, the clients, the chat services shared with the fast lane (the chat and the
 * voice service in the worker's variants: Claude's files are read with Claude's rights) and the worker's own services.
 */
export function createWorkerContainer(env: Environment): Container {
  const container = createCoreContainer(env);
  bindClients(container);
  bindSharedChatServices(container);
  for (const service of [
    WorkerState,
    WorkerPaths,
    IsolationRunner,
    WorkerChat,
    WorkerVoiceService,
  ]) {
    container.bind(service).toSelf();
  }
  // Claude's folders ↔ the state bucket: the AWS CLI as Claude's user
  const isolation = container.get<IsolationRunner>(IsolationRunner);
  const cli: AwsCli = { run: (...args) => isolation.awsClaude(...args) };
  container.bind(AWS_CLI).toInstance(cli);
  container.bind(S3TreeSync).toSelf();
  // The shared services take the worker's variants under their own tokens
  container.bind(Chat).toInstance(container.get(WorkerChat));
  container.bind(VoiceService).toInstance(container.get(WorkerVoiceService));
  for (const service of [
    ServerHold,
    ClaudeInput,
    WorkerActivity,
    RateLimits,
    InterruptedTask,
    WorkerSettings,
    SideProjects,
    SessionPersistence,
    SimulatedLimit,
    StepRecorder,
    AgentMessages,
    AgentsView,
    TurnSteps,
    TurnStatusMessage,
    TurnTracker,
    BackgroundTasks,
    SavedPlans,
    ToolPermissions,
    WorkerStatus,
    OncallNotes,
    GitHubBroker,
    ClaudeSessionRunner,
    MessageDelivery,
    WorkerTimeZone,
    WorkerCommands,
    WorkerLane,
  ]) {
    container.bind(service).toSelf();
  }
  return container;
}
