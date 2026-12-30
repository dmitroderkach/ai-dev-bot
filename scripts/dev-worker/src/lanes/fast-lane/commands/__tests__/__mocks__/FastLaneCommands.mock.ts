import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AwsClients } from '../../../../../clients/aws/AwsClients';
import { GeocodingClient } from '../../../../../clients/GeocodingClient';
import { StateStore } from '../../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../../core/BestEffort';
import { Config } from '../../../../../core/Config';
import type { Container } from '../../../../../di/container';
import { FastLaneSession } from '../../../session/FastLaneSession';
import { FastLaneState } from '../../../session/FastLaneState';
import { LimitGate } from '../../../session/LimitGate';
import { ClaudeLimitText } from '../../../../../services/chat/ClaudeLimitText';
import { ClaudeModels } from '../../../../../services/ClaudeModels';
import { ClaudeTokenIdentity } from '../../../../../services/limits/ClaudeTokenIdentity';
import { LimitCancelButton } from '../../../../../services/limits/LimitCancelButton';
import { LimitContinuationStore } from '../../../../../services/limits/LimitContinuationStore';
import { HANDED_OVER, HandOverService } from '../../../tools/HandOverService';
import { Chat } from '../../../../../services/chat/Chat';
import { ChatMenu } from '../../../../../services/chat/ChatMenu';
import { OwnerTimeZone } from '../../../../../services/chat/OwnerTimeZone';
import { StepDetailsMessage } from '../../../../../services/chat/StepDetailsMessage';
import { PinnedStatus } from '../../../../../services/chat/PinnedStatus';
import { ProjectsCommand } from '../../../../../commands/ProjectsCommand';
import { ProjectArchive } from '../../../../../services/projects/ProjectArchive';
import { ProjectMessages } from '../../../../../services/projects/ProjectMessages';
import { ProjectStore } from '../../../../../services/projects/ProjectStore';
import { ScheduledTaskStore } from '../../../../../services/schedule/ScheduledTaskStore';
import { SimulatedLimitState } from '../../../../../services/limits/SimulatedLimitState';
import { SeriesConfirmations } from '../../../../../services/schedule/SeriesConfirmations';
import { MemoryS3 } from '../../../../../test-utils/MemoryS3';
import type { IncomingMessage } from '../../../../../types/chat';
import type { ContextUsage } from '../../../../../types/settings';
import type { InlineKeyboard, TelegramMessage } from '../../../../../types/telegram';
import { CompactCommand } from '../../../../../commands/CompactCommand';
import { LanguageCommand } from '../../../../../commands/LanguageCommand';
import { FastLaneCommands } from '../../FastLaneCommands';
import { SettingsCommands } from '../../../../../commands/SettingsCommands';
import { StepDetailsCommand } from '../../../../../commands/StepDetailsCommand';
import { VoiceCommand } from '../../../../../commands/VoiceCommand';
import { FastLanePlans } from '../../FastLanePlans';
import { FastLaneScheduledCommands } from '../../FastLaneScheduledCommands';
import { FastLaneTimeZone } from '../../FastLaneTimeZone';
import { FastLaneWorkerCommands } from '../../FastLaneWorkerCommands';
import { FastLaneWorkerLink } from '../../FastLaneWorkerLink';

/** What the aliases stand for in this Claude Code. */
export const RESOLVED = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-6',
  opus: 'claude-opus-5-6',
  fable: 'claude-fable-5-2',
};

/** One thing the commands sent to the chat, in the order sent. */
export interface SentItem {
  text?: string;
  html?: string;
  markup?: InlineKeyboard;
  edit?: number;
  editButtons?: number;
  file?: string;
}

/** The settings the fast lane's live session was given. */
export interface AppliedSettings {
  model: string;
  effort: string | null;
  autoCompactWindow?: number | null;
}

/** What a commands test works with. */
export interface CommandsFixture {
  bucket: MemoryS3;
  sent: SentItem[];
  applied: AppliedSettings[];
  toWorker: IncomingMessage[];
  chat: MockProxy<Chat>;
  handOver: MockProxy<HandOverService>;
  session: MockProxy<FastLaneSession>;
  voice: MockProxy<VoiceCommand>;
  /** The check of a typed model id (accepted unless a test says so). */
  models: MockProxy<ClaudeModels>;
  geocoding: MockProxy<GeocodingClient>;
  pinned: MockProxy<PinnedStatus>;
  /** The owner chat's command menu (set on a /language change). */
  menu: MockProxy<ChatMenu>;
  /** The simulated limit of /simlimit (enabled: the template's own stack). */
  simulatedLimit: MockProxy<SimulatedLimitState>;
  /** The fast lane's link to the worker and the shared settings (real, over the bucket and the hand-over mock). */
  workerLink: FastLaneWorkerLink;
  /** An object of the bucket as JSON (undefined when missing). */
  json(key: string): Record<string, unknown> | undefined;
}

let nextMessageId = 100;

/** A chat mock that records what is sent (`sent`), with message ids for the sends. */
export function recordingChat(sent: SentItem[]): MockProxy<Chat> {
  const chat = mock<Chat>();
  const sentMessage = () => ({ message_id: ++nextMessageId }) as TelegramMessage;
  chat.say.mockImplementation(async (text) => {
    sent.push({ text });
    return sentMessage();
  });
  chat.sayHtml.mockImplementation(async (html, markup) => {
    sent.push({ html, markup });
    return sentMessage();
  });
  chat.editHtml.mockImplementation(async (id, html, markup) => {
    sent.push({ edit: id, html, markup });
    return true;
  });
  chat.editButtons.mockImplementation(async (id) => {
    sent.push({ editButtons: id });
  });
  chat.sendFile.mockImplementation(async (path) => {
    sent.push({ file: path });
  });
  return chat;
}

/** The state bucket over an in-memory S3 (objects given as JSON values), with best effort running its action. */
export function bindStateStore(container: Container, objects: Record<string, unknown>): MemoryS3 {
  const bucket = new MemoryS3(
    Object.fromEntries(
      Object.entries(objects).map(([key, value]) => [
        key,
        typeof value === 'string' ? value : JSON.stringify(value),
      ])
    )
  );
  const aws = mock<AwsClients>();
  aws.s3.mockReturnValue(bucket as never);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  container
    .bind(Config)
    .toInstance(
      new Config({ STATE_BUCKET: 'bucket', CHAT_INBOX_DIR: mkdtempSync(join(tmpdir(), 'inbox-')) })
    );
  container.bind(AwsClients).toInstance(aws);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(StateStore).toSelf();
  return bucket;
}

/**
 * Bind FastLaneCommands and the classes it routes to on an in-memory bucket; the fast lane's session, hand-overs, the
 * /voice command and geocoding as mocks.
 */
export function bindCommandsFixture(
  container: Container,
  objects: Record<string, unknown> = {},
  own: ContextUsage | null = null,
  { simulation = false }: { simulation?: boolean } = {}
): CommandsFixture {
  const bucket = bindStateStore(container, objects);
  const sent: SentItem[] = [];
  const fixture: CommandsFixture = {
    bucket,
    sent,
    applied: [],
    toWorker: [],
    chat: recordingChat(sent),
    handOver: mock<HandOverService>(),
    session: mock<FastLaneSession>(),
    voice: mock<VoiceCommand>(),
    models: mock<ClaudeModels>(),
    geocoding: mock<GeocodingClient>(),
    pinned: mock<PinnedStatus>(),
    menu: mock<ChatMenu>(),
    simulatedLimit: mock<SimulatedLimitState>({ enabled: simulation }),
    get workerLink() {
      return container.get<FastLaneWorkerLink>(FastLaneWorkerLink);
    },
    json: (key) => {
      const text = bucket.read(key);
      return text === null ? undefined : (JSON.parse(text) as Record<string, unknown>);
    },
  };
  const handOver = fixture.handOver;
  handOver.handOverRaw.mockImplementation(async (message) => {
    fixture.toWorker.push(message);
    return HANDED_OVER;
  });
  fixture.session.applyFastLane.mockImplementation(async (value) => {
    fixture.applied.push(value);
    return true;
  });
  fixture.session.ownContext.mockResolvedValue(own);
  container.bind(Chat).toInstance(fixture.chat);
  container.bind(ScheduledTaskStore).toSelf();
  container.bind(SeriesConfirmations).toSelf();
  container.bind(VoiceCommand).toInstance(fixture.voice);
  fixture.models.check.mockResolvedValue('accepted');
  fixture.models.resolved.mockResolvedValue({ ...RESOLVED });
  container.bind(ClaudeModels).toInstance(fixture.models);
  container.bind(SettingsCommands).toSelf();
  container.bind(CompactCommand).toSelf();
  container.bind(LanguageCommand).toSelf();
  container.bind(GeocodingClient).toInstance(fixture.geocoding);
  container.bind(HandOverService).toInstance(handOver);
  container.bind(FastLaneSession).toInstance(fixture.session);
  container.bind(PinnedStatus).toInstance(fixture.pinned);
  container.bind(OwnerTimeZone).toSelf();
  container.bind(ChatMenu).toInstance(fixture.menu);
  container.bind(SimulatedLimitState).toInstance(fixture.simulatedLimit);
  // "✖️ Don't continue" under the worker's limit line: the real gate on the bucket
  container.bind(FastLaneState).toSelf();
  container.bind(ClaudeLimitText).toSelf();
  container.bind(ClaudeTokenIdentity).toSelf();
  container.bind(LimitContinuationStore).toSelf();
  container.bind(LimitCancelButton).toSelf();
  container.bind(LimitGate).toSelf();
  container.bind(StepDetailsMessage).toSelf();
  container.bind(StepDetailsCommand).toSelf();
  for (const service of [ProjectStore, ProjectMessages, ProjectArchive, ProjectsCommand])
    container.bind(service).toSelf();
  for (const service of [
    FastLaneWorkerLink,
    FastLaneScheduledCommands,
    FastLaneTimeZone,
    FastLanePlans,
    FastLaneWorkerCommands,
    FastLaneCommands,
  ])
    container.bind(service).toSelf();
  return fixture;
}
