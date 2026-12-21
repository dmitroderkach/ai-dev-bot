import { GitHubTokenSource } from '../../clients/github/GitHubTokenSource';
import { FastLaneCommands } from './commands/FastLaneCommands';
import type { Environment } from '../../types/environment';
import { bindClients } from '../../di/client-bindings';
import type { Container } from '../../di/container';
import { createCoreContainer } from '../../di/container-config';
import { bindSharedChatServices } from '../../di/shared-bindings';
import { Chat } from '../../services/chat/Chat';
import { SeriesConfirmations } from '../../services/schedule/SeriesConfirmations';
import { TaintGate } from '../../services/TaintGate';
import { TypingKeeper } from '../../services/chat/TypingKeeper';
import { VoiceService } from '../../services/VoiceService';
import { AssistantTools } from './AssistantTools';
import { BusyMarker } from './session/BusyMarker';
import { ClaudeProcesses } from './session/ClaudeProcesses';
import { FastLane } from './FastLane';
import { FastLaneChat } from './chat/FastLaneChat';
import { FastLaneGitHub } from './tools/FastLaneGitHub';
import { FastLaneNotes } from './session/FastLaneNotes';
import { FastLaneSecrets } from './session/FastLaneSecrets';
import { FastLaneSession } from './session/FastLaneSession';
import { FastLaneState } from './session/FastLaneState';
import { FastLaneChatMenu } from './chat/FastLaneChatMenu';
import { FastLaneStatus } from './chat/FastLaneStatus';
import { FastLaneTools } from './tools/FastLaneTools';
import { FastLanePlans } from './commands/FastLanePlans';
import { FastLaneScheduledCommands } from './commands/FastLaneScheduledCommands';
import { FastLaneTimeZone } from './commands/FastLaneTimeZone';
import { FastLaneWorkerCommands } from './commands/FastLaneWorkerCommands';
import { FastLaneWorkerLink } from './commands/FastLaneWorkerLink';
import { GitHubTools } from './tools/GitHubTools';
import { ScheduleTools } from './tools/ScheduleTools';
import { HandOverService } from './tools/HandOverService';
import { Analyst } from './session/Analyst';
import { IsolatedSessions } from './session/IsolatedSessions';
import { LimitGate } from './session/LimitGate';

/**
 * The fast lane's composition root: the core, the clients (GitHub with the read-only token), the chat services and the
 * lane's own services. `env` is the process environment plus the secrets the clients read (the bot token, the chat id,
 * the Google key: kept in this object, never in process.env).
 */
export function createFastLaneContainer(env: Environment, secrets: FastLaneSecrets): Container {
  const container = createCoreContainer(env);
  bindClients(container, new GitHubTokenSource(secrets.githubToken));
  container.bind(FastLaneSecrets).toInstance(secrets);
  container.bind(Chat).to(FastLaneChat);
  bindSharedChatServices(container);
  for (const service of [
    SeriesConfirmations,
    TaintGate,
    TypingKeeper,
    VoiceService,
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
    FastLaneChatMenu,
    FastLaneTools,
    FastLanePlans,
    FastLaneScheduledCommands,
    FastLaneTimeZone,
    FastLaneWorkerCommands,
    FastLaneWorkerLink,
    GitHubTools,
    ScheduleTools,
    HandOverService,
    Analyst,
    IsolatedSessions,
    LimitGate,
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
