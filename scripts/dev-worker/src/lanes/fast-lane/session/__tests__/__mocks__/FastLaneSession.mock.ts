import { mock, type MockProxy } from 'vitest-mock-extended';
import { ClaudeSdk } from '../../../../../clients/ClaudeSdk';
import { StateStore } from '../../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../../core/BestEffort';
import { Config } from '../../../../../core/Config';
import { FailureReporter } from '../../../../../core/FailureReporter';
import { TelegramOutage } from '../../../../../core/TelegramOutage';
import type { Container } from '../../../../../di/container';
import { AnthropicTokenProxy } from '../../../../../services/AnthropicTokenProxy';
import { Chat } from '../../../../../services/chat/Chat';
import { ChatLog } from '../../../../../services/chat/ChatLog';
import { ClaudeLimitText } from '../../../../../services/chat/ClaudeLimitText';
import { FinalAnswers } from '../../../../../services/chat/FinalAnswers';
import { Interactions } from '../../../../../services/chat/Interactions';
import { OwnerTimeZone } from '../../../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../../../services/chat/PinnedStatus';
import { TaintGate } from '../../../../../services/TaintGate';
import { TypingKeeper } from '../../../../../services/chat/TypingKeeper';
import { VoiceReplies } from '../../../../../services/voice/VoiceReplies';
import { VoiceTriggers } from '../../../../../services/voice/VoiceTriggers';
import { VoiceService } from '../../../../../services/VoiceService';
import { BusyMarker } from '../../BusyMarker';
import { ClaudeProcesses } from '../../ClaudeProcesses';
import { FastLaneSecrets } from '../../FastLaneSecrets';
import { FastLaneSession } from '../../FastLaneSession';
import { FastLaneState } from '../../FastLaneState';
import { FastLaneTools } from '../../../tools/FastLaneTools';
import { HandOverService } from '../../../tools/HandOverService';
import { LimitGate } from '../../LimitGate';

/** The Google TTS key of the tests (a voice reply is made only with one). */
const TEST_TTS_KEY = 'tts-key';

/** The mocks of FastLaneSession's dependencies (the lane's state is a real one). */
export interface SessionMocks {
  chat: MockProxy<Chat>;
  pinned: MockProxy<PinnedStatus>;
  typing: MockProxy<TypingKeeper>;
  taint: MockProxy<TaintGate>;
  voice: MockProxy<VoiceService>;
  voiceReplies: MockProxy<VoiceReplies>;
  /** Telegram outages: the answers kept (FinalAnswers is the real one on it). */
  outage: MockProxy<TelegramOutage>;
  failures: MockProxy<FailureReporter>;
  state: FastLaneState;
  /** The continuation a refused turn begins (none by default: the plain limit line). */
  limitGate: MockProxy<LimitGate>;
}

/** Bind FastLaneSession with mocks (best effort runs its action) and return them. */
export function bindSessionMocks(container: Container): SessionMocks {
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  const mocks: SessionMocks = {
    chat: mock<Chat>(),
    pinned: mock<PinnedStatus>(),
    typing: mock<TypingKeeper>(),
    taint: mock<TaintGate>(),
    voice: mock<VoiceService>(),
    voiceReplies: mock<VoiceReplies>(),
    outage: mock<TelegramOutage>(),
    failures: mock<FailureReporter>(),
    state: new FastLaneState(),
    limitGate: mock<LimitGate>(),
  };
  container.bind(ClaudeSdk).toInstance(mock<ClaudeSdk>());
  container.bind(FastLaneTools).toInstance(mock<FastLaneTools>());
  container.bind(AnthropicTokenProxy).toInstance(mock<AnthropicTokenProxy>());
  container
    .bind(FastLaneSecrets)
    .toInstance(new FastLaneSecrets('claude', 'bot', '1', null, TEST_TTS_KEY));
  container.bind(FastLaneState).toInstance(mocks.state);
  container.bind(Interactions).toInstance(mock<Interactions>());
  container.bind(Chat).toInstance(mocks.chat);
  container.bind(VoiceService).toInstance(mocks.voice);
  container.bind(VoiceReplies).toInstance(mocks.voiceReplies);
  container.bind(ChatLog).toInstance(mock<ChatLog>());
  // The limit's line is rendered for real: the tests read it in the chat language and the owner's zone
  container.bind(OwnerTimeZone).toSelf();
  container.bind(ClaudeLimitText).toSelf();
  container.bind(PinnedStatus).toInstance(mocks.pinned);
  container.bind(TelegramOutage).toInstance(mocks.outage);
  container.bind(FailureReporter).toInstance(mocks.failures);
  container.bind(FinalAnswers).toSelf();
  container.bind(TypingKeeper).toInstance(mocks.typing);
  container.bind(TaintGate).toInstance(mocks.taint);
  container.bind(HandOverService).toInstance(mock<HandOverService>());
  container.bind(LimitGate).toInstance(mocks.limitGate);
  container.bind(BusyMarker).toInstance(mock<BusyMarker>());
  container.bind(ClaudeProcesses).toInstance(mock<ClaudeProcesses>());
  container.bind(StateStore).toInstance(mock<StateStore>());
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(Config).toInstance(new Config({}));
  mocks.limitGate.onRefusedTurn.mockResolvedValue(null);
  container.bind(VoiceTriggers).toSelf();
  container.bind(FastLaneSession).toSelf();
  return mocks;
}
