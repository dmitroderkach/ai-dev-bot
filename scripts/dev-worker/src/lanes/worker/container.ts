import { join } from 'node:path';
import { ClaudeSdk } from '../../clients/ClaudeSdk';
import { GeocodingClient } from '../../clients/GeocodingClient';
import { CompactCommand } from '../../commands/CompactCommand';
import { SettingsCommands } from '../../commands/SettingsCommands';
import { ChatNotifier } from '../../core/ChatNotifier';
import type { Environment } from '../../core/Config';
import { TelegramChatNotifier } from '../../core/TelegramChatNotifier';
import { bindClients } from '../../di/client-bindings';
import type { Container } from '../../di/container';
import { createCoreContainer } from '../../di/container-config';
import { AnthropicTokenProxy } from '../../services/AnthropicTokenProxy';
import { Chat } from '../../services/Chat';
import { ChatLog } from '../../services/ChatLog';
import { IncomingAssembler } from '../../services/IncomingAssembler';
import { Interactions } from '../../services/Interactions';
import { OwnerTimeZone } from '../../services/OwnerTimeZone';
import { PendingWork } from '../../services/PendingWork';
import { PinnedStatus } from '../../services/PinnedStatus';
import { ScheduledTaskStore } from '../../services/ScheduledTaskStore';
import { VoiceReplies } from '../../services/VoiceReplies';
import { VoiceService } from '../../services/VoiceService';
import { VoiceSettings } from '../../services/VoiceSettings';
import { claudeHome } from '../../utils/Isolation';
import { AgentsView } from './AgentsView';
import { BackgroundTasks } from './BackgroundTasks';
import { ClaudeInput } from './ClaudeInput';
import { ClaudeSessionRunner } from './ClaudeSessionRunner';
import { GitHubBroker } from './GitHubBroker';
import { IsolationRunner } from './IsolationRunner';
import { MessageDelivery } from './MessageDelivery';
import { OncallNotes } from './OncallNotes';
import { RateLimits } from './RateLimits';
import { SavedPlans } from './SavedPlans';
import { SessionPersistence } from './SessionPersistence';
import { ToolPermissions } from './ToolPermissions';
import { TurnTracker } from './TurnTracker';
import { WorkerActivity } from './WorkerActivity';
import { WorkerChat } from './WorkerChat';
import { WorkerCommands } from './WorkerCommands';
import { WorkerLane } from './WorkerLane';
import { WorkerPaths } from './WorkerPaths';
import { WorkerSettings } from './WorkerSettings';
import { WorkerState } from './WorkerState';
import { WorkerStatus } from './WorkerStatus';
import { WorkerTimeZone } from './WorkerTimeZone';
import { WorkerVoiceService } from './WorkerVoiceService';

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
  container.bind(ChatNotifier).to(TelegramChatNotifier);
  for (const service of [
    WorkerState,
    WorkerPaths,
    IsolationRunner,
    WorkerChat,
    WorkerVoiceService,
  ]) {
    container.bind(service).toSelf();
  }
  // The shared services take the worker's variants under their own tokens
  container.bind(Chat).toInstance(container.get(WorkerChat));
  for (const service of [
    ClaudeSdk,
    GeocodingClient,
    AnthropicTokenProxy,
    ChatLog,
    IncomingAssembler,
    Interactions,
    OwnerTimeZone,
    PendingWork,
    PinnedStatus,
    ScheduledTaskStore,
    VoiceReplies,
    VoiceSettings,
    CompactCommand,
    SettingsCommands,
  ]) {
    container.bind(service).toSelf();
  }
  container.bind(VoiceService).toInstance(container.get(WorkerVoiceService));
  for (const service of [
    ClaudeInput,
    WorkerActivity,
    RateLimits,
    WorkerSettings,
    SessionPersistence,
    AgentsView,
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
