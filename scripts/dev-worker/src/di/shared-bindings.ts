import { ClaudeSdk } from '../clients/ClaudeSdk';
import { GeocodingClient } from '../clients/GeocodingClient';
import { CompactCommand } from '../commands/CompactCommand';
import { LanguageCommand } from '../commands/LanguageCommand';
import { ProjectsCommand } from '../commands/ProjectsCommand';
import { SettingsCommands } from '../commands/SettingsCommands';
import { StepDetailsCommand } from '../commands/StepDetailsCommand';
import { VoiceCommand } from '../commands/VoiceCommand';
import { ChatNotifier } from '../core/ChatNotifier';
import { TelegramChatNotifier } from '../services/chat/TelegramChatNotifier';
import { AnthropicTokenProxy } from '../services/AnthropicTokenProxy';
import { ClaudeModels } from '../services/ClaudeModels';
import { ChatLog } from '../services/chat/ChatLog';
import { ClaudeLimitText } from '../services/chat/ClaudeLimitText';
import { FinalAnswers } from '../services/chat/FinalAnswers';
import { ChatMenu } from '../services/chat/ChatMenu';
import { GeminiSpeechBudget } from '../services/voice/GeminiSpeechBudget';
import { IncomingAssembler } from '../services/chat/IncomingAssembler';
import { Interactions } from '../services/chat/Interactions';
import { OwnerTimeZone } from '../services/chat/OwnerTimeZone';
import { PendingWork } from '../services/chat/PendingWork';
import { PinnedStatus } from '../services/chat/PinnedStatus';
import { StepDetailsMessage } from '../services/chat/StepDetailsMessage';
import { ClaudeTokenIdentity } from '../services/limits/ClaudeTokenIdentity';
import { LimitCancelButton } from '../services/limits/LimitCancelButton';
import { LimitContinuationStore } from '../services/limits/LimitContinuationStore';
import { LimitSimulationScope } from '../services/limits/LimitSimulationScope';
import { SimulatedLimitState } from '../services/limits/SimulatedLimitState';
import { ProjectArchive } from '../services/projects/ProjectArchive';
import { ProjectMessages } from '../services/projects/ProjectMessages';
import { ProjectStore } from '../services/projects/ProjectStore';
import { ScheduledTaskStore } from '../services/schedule/ScheduledTaskStore';
import { VoiceReplies } from '../services/voice/VoiceReplies';
import { VoiceSettings } from '../services/voice/VoiceSettings';
import { VoiceTriggers } from '../services/voice/VoiceTriggers';
import type { Container } from './container';

/**
 * The chat services both lanes share (one class each, the same behaviour in the worker and the fast lane), bound
 * `.toSelf()`, and failure reports to the owner's chat through Telegram. A lane binds its own variants (the chat, the
 * voice service) and its own services next to these.
 */
export function bindSharedChatServices(container: Container): void {
  container.bind(ChatNotifier).to(TelegramChatNotifier);
  for (const service of [
    ClaudeSdk,
    GeocodingClient,
    AnthropicTokenProxy,
    ChatLog,
    ChatMenu,
    ClaudeLimitText,
    ClaudeModels,
    FinalAnswers,
    GeminiSpeechBudget,
    IncomingAssembler,
    Interactions,
    OwnerTimeZone,
    PendingWork,
    PinnedStatus,
    ProjectArchive,
    ProjectMessages,
    ProjectStore,
    ScheduledTaskStore,
    StepDetailsMessage,
    ClaudeTokenIdentity,
    LimitContinuationStore,
    LimitCancelButton,
    LimitSimulationScope,
    SimulatedLimitState,
    VoiceReplies,
    VoiceSettings,
    VoiceTriggers,
    CompactCommand,
    LanguageCommand,
    ProjectsCommand,
    SettingsCommands,
    StepDetailsCommand,
    VoiceCommand,
  ]) {
    container.bind(service).toSelf();
  }
}
