import { mock, type MockProxy } from 'vitest-mock-extended';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import { FailureReporter } from '../../../../core/FailureReporter';
import { TelegramOutage } from '../../../../core/TelegramOutage';
import type { Container } from '../../../../di/container';
import { ChatLog } from '../../../../services/chat/ChatLog';
import { FinalAnswers } from '../../../../services/chat/FinalAnswers';
import { IncomingAssembler } from '../../../../services/chat/IncomingAssembler';
import { Interactions } from '../../../../services/chat/Interactions';
import { PinnedStatus } from '../../../../services/chat/PinnedStatus';
import { StepDetailsMessage } from '../../../../services/chat/StepDetailsMessage';
import { VoiceReplies } from '../../../../services/voice/VoiceReplies';
import { VoiceService } from '../../../../services/VoiceService';
import { AgentsView } from '../../background/AgentsView';
import { OncallNotes } from '../../chat/OncallNotes';
import { InterruptedTask } from '../../turns/InterruptedTask';
import { RateLimits } from '../../turns/RateLimits';
import { TurnSteps } from '../../turns/TurnSteps';
import { WorkerActivity } from '../../WorkerActivity';
import { bindWorkerTurnMocks, type WorkerTurnMocks } from './WorkerTurns.mock';

/** The Google TTS key of the tests (a voice reply is made only with one). */
export const TEST_TTS_KEY = 'tts-key';

/** The message id Telegram gives every message the tests send. */
export const SENT_MESSAGE_ID = 101;

/** WorkerTurnMocks with every other dependency of TurnTracker / MessageDelivery as a typed mock. */
export interface TurnDeliveryMocks extends WorkerTurnMocks {
  /** The environment Config reads (change it before the class is resolved). */
  env: Record<string, string>;
  bestEffort: MockProxy<BestEffort>;
  limits: MockProxy<RateLimits>;
  /** The interrupted task's continuation: none planned, nothing queued, nothing due (unless a test says so). */
  interrupted: MockProxy<InterruptedTask>;
  /** The steps' details: none kept, no button (unless a test says so). */
  steps: MockProxy<TurnSteps>;
  /** The status message of an ended turn with its details' button (TurnStatusMessage is the real one). */
  details: MockProxy<StepDetailsMessage>;
  agents: MockProxy<AgentsView>;
  incoming: MockProxy<IncomingAssembler>;
  interactions: MockProxy<Interactions>;
  voice: MockProxy<VoiceService>;
  voiceReplies: MockProxy<VoiceReplies>;
  activity: MockProxy<WorkerActivity>;
  oncall: MockProxy<OncallNotes>;
  chatLog: MockProxy<ChatLog>;
  pinned: MockProxy<PinnedStatus>;
  failures: MockProxy<FailureReporter>;
  /** Telegram outages: the answers kept (FinalAnswers is the real one on it). */
  outage: MockProxy<TelegramOutage>;
}

/**
 * Bind TurnTracker and MessageDelivery (bindWorkerTurnMocks) with the rest of their dependencies typed: best effort
 * runs its action, Telegram returns SENT_MESSAGE_ID, no plan limit, the answer has no voice block and nothing was seen in
 * a subagent's view.
 */
export function bindTurnDeliveryMocks(container: Container): TurnDeliveryMocks {
  const base = bindWorkerTurnMocks(container);
  const mocks: TurnDeliveryMocks = {
    ...base,
    env: {},
    bestEffort: mock<BestEffort>(),
    limits: mock<RateLimits>(),
    interrupted: mock<InterruptedTask>(),
    steps: mock<TurnSteps>(),
    details: mock<StepDetailsMessage>(),
    agents: mock<AgentsView>(),
    incoming: mock<IncomingAssembler>(),
    interactions: mock<Interactions>(),
    voice: mock<VoiceService>(),
    voiceReplies: mock<VoiceReplies>(),
    activity: mock<WorkerActivity>(),
    oncall: mock<OncallNotes>(),
    chatLog: mock<ChatLog>(),
    pinned: mock<PinnedStatus>(),
    failures: mock<FailureReporter>(),
    outage: mock<TelegramOutage>(),
  };
  const sent = { message_id: SENT_MESSAGE_ID };
  mocks.bestEffort.run.mockImplementation((_call, action) => action());
  mocks.workerChat.call.mockResolvedValue(sent);
  mocks.workerChat.say.mockResolvedValue(sent);
  mocks.chat.call.mockResolvedValue(sent);
  mocks.chat.say.mockResolvedValue(sent);
  mocks.limits.limitInForce.mockReturnValue(false);
  mocks.steps.keyboard.mockReturnValue(undefined);
  mocks.steps.finish.mockResolvedValue(undefined);
  mocks.interrupted.onRefusedTurn.mockResolvedValue(null);
  mocks.interrupted.queue.mockResolvedValue(false);
  mocks.interrupted.beforeDelivery.mockResolvedValue(false);
  mocks.voice.splitVoiceBlock.mockImplementation((text) => ({ text, spoken: null }));
  mocks.voice.voiceMode.mockReturnValue('off');
  mocks.agents.notAgainAfterView.mockImplementation((text) => text);
  mocks.chatLog.append.mockResolvedValue(undefined);
  container.bind(Config).toInstance(new Config(mocks.env));
  container.bind(BestEffort).toInstance(mocks.bestEffort);
  container.bind(RateLimits).toInstance(mocks.limits);
  container.bind(InterruptedTask).toInstance(mocks.interrupted);
  container.bind(TurnSteps).toInstance(mocks.steps);
  container.bind(StepDetailsMessage).toInstance(mocks.details);
  container.bind(AgentsView).toInstance(mocks.agents);
  container.bind(IncomingAssembler).toInstance(mocks.incoming);
  container.bind(Interactions).toInstance(mocks.interactions);
  container.bind(VoiceService).toInstance(mocks.voice);
  container.bind(VoiceReplies).toInstance(mocks.voiceReplies);
  container.bind(WorkerActivity).toInstance(mocks.activity);
  container.bind(OncallNotes).toInstance(mocks.oncall);
  container.bind(ChatLog).toInstance(mocks.chatLog);
  container.bind(PinnedStatus).toInstance(mocks.pinned);
  container.bind(FailureReporter).toInstance(mocks.failures);
  container.bind(TelegramOutage).toInstance(mocks.outage);
  container.bind(FinalAnswers).toSelf();
  return mocks;
}
