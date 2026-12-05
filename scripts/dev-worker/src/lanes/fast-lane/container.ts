import { GitHubTokenSource } from '../../clients/GitHubTokenSource';
import { ClaudeSdk } from '../../clients/ClaudeSdk';
import { GeocodingClient } from '../../clients/GeocodingClient';
import { CompactCommand } from '../../commands/CompactCommand';
import { FastLaneCommands } from '../../commands/FastLaneCommands';
import { SettingsCommands } from '../../commands/SettingsCommands';
import { ChatNotifier } from '../../core/ChatNotifier';
import { TelegramChatNotifier } from '../../core/TelegramChatNotifier';
import type { Environment } from '../../core/Config';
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
import { SeriesConfirmations } from '../../services/SeriesConfirmations';
import { TaintGate } from '../../services/TaintGate';
import { TypingKeeper } from '../../services/TypingKeeper';
import { VoiceReplies } from '../../services/VoiceReplies';
import { VoiceService } from '../../services/VoiceService';
import { VoiceSettings } from '../../services/VoiceSettings';
import { AssistantTools } from './AssistantTools';
import { BusyMarker } from './BusyMarker';
import { ClaudeProcesses } from './ClaudeProcesses';
import { FastLane } from './FastLane';
import { FastLaneChat } from './FastLaneChat';
import { FastLaneGitHub } from './FastLaneGitHub';
import { FastLaneNotes } from './FastLaneNotes';
import { FastLaneSecrets } from './FastLaneSecrets';
import { FastLaneSession } from './FastLaneSession';
import { FastLaneState } from './FastLaneState';
import { FastLaneStatus } from './FastLaneStatus';
import { FastLaneTools } from './FastLaneTools';
import { HandOverService } from './HandOverService';
import { IsolatedSessions } from './IsolatedSessions';

/**
 * The fast lane's composition root: the core, the clients (GitHub with the read-only token), the chat services and the
 * lane's own services. `env` is the process environment plus the secrets the clients read (the bot token, the chat id,
 * the Google key: kept in this object, never in process.env).
 */
export function createFastLaneContainer(env: Environment, secrets: FastLaneSecrets): Container {
  const container = createCoreContainer(env);
  bindClients(container, new GitHubTokenSource(secrets.githubToken));
  container.bind(FastLaneSecrets).toInstance(secrets);
  container.bind(ChatNotifier).to(TelegramChatNotifier);
  container.bind(Chat).to(FastLaneChat);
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
    SeriesConfirmations,
    TaintGate,
    TypingKeeper,
    VoiceReplies,
    VoiceService,
    VoiceSettings,
    CompactCommand,
    SettingsCommands,
    FastLaneCommands,
    AssistantTools,
    BusyMarker,
    ClaudeProcesses,
    FastLane,
    FastLaneGitHub,
    FastLaneNotes,
    FastLaneSession,
    FastLaneState,
    FastLaneStatus,
    FastLaneTools,
    HandOverService,
    IsolatedSessions,
  ]) {
    container.bind(service).toSelf();
  }
  return container;
}

/** The environment of the fast lane's clients: the process's, the secrets they read, the inbox. */
export function fastLaneEnvironment(
  base: Environment,
  secrets: FastLaneSecrets,
  inboxDir: string
): Environment {
  return {
    ...base,
    TELEGRAM_BOT_TOKEN: secrets.botToken,
    TELEGRAM_CHAT_ID: secrets.chatId,
    GOOGLE_TTS_API_KEY: secrets.googleKey ?? '',
    CHAT_INBOX_DIR: inboxDir,
  };
}
