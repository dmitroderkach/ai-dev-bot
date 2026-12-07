import { ClaudeSdk } from '../clients/ClaudeSdk';
import { GeocodingClient } from '../clients/GeocodingClient';
import { CompactCommand } from '../commands/CompactCommand';
import { LanguageCommand } from '../commands/LanguageCommand';
import { SettingsCommands } from '../commands/SettingsCommands';
import { VoiceCommand } from '../commands/VoiceCommand';
import { ChatNotifier } from '../core/ChatNotifier';
import { TelegramChatNotifier } from '../services/TelegramChatNotifier';
import { AnthropicTokenProxy } from '../services/AnthropicTokenProxy';
import { ChatLog } from '../services/ChatLog';
import { ClaudeLimitText } from '../services/ClaudeLimitText';
import { FinalAnswers } from '../services/FinalAnswers';
import { ChatMenu } from '../services/ChatMenu';
import { GeminiSpeechBudget } from '../services/GeminiSpeechBudget';
import { IncomingAssembler } from '../services/IncomingAssembler';
import { Interactions } from '../services/Interactions';
import { OwnerTimeZone } from '../services/OwnerTimeZone';
import { PendingWork } from '../services/PendingWork';
import { PinnedStatus } from '../services/PinnedStatus';
import { ScheduledTaskStore } from '../services/ScheduledTaskStore';
import { VoiceReplies } from '../services/VoiceReplies';
import { VoiceSettings } from '../services/VoiceSettings';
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
    FinalAnswers,
    GeminiSpeechBudget,
    IncomingAssembler,
    Interactions,
    OwnerTimeZone,
    PendingWork,
    PinnedStatus,
    ScheduledTaskStore,
    VoiceReplies,
    VoiceSettings,
    CompactCommand,
    LanguageCommand,
    SettingsCommands,
    VoiceCommand,
  ]) {
    container.bind(service).toSelf();
  }
}
