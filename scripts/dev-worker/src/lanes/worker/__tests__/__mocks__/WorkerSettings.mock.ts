import { createHash } from 'node:crypto';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { AwsClients } from '../../../../clients/aws/AwsClients';
import { StateStore } from '../../../../clients/aws/StateStore';
import { BestEffort } from '../../../../core/BestEffort';
import { Config } from '../../../../core/Config';
import type { Container } from '../../../../di/container';
import { Translator } from '../../../../i18n/Translator';
import { Chat } from '../../../../services/chat/Chat';
import { OwnerTimeZone } from '../../../../services/chat/OwnerTimeZone';
import { PinnedStatus } from '../../../../services/chat/PinnedStatus';
import { VoiceSettings } from '../../../../services/voice/VoiceSettings';
import { MemoryS3 } from '../../../../test-utils/MemoryS3';
import { WorkerSettings } from '../../settings/WorkerSettings';
import { WorkerState } from '../../session/WorkerState';

/** The state bucket's name in the tests. */
export const TEST_BUCKET = 'bucket';

/** The state bucket of a worker test: an in-memory S3 behind a real StateStore. */
export interface MemoryStateBucket {
  bucket: MemoryS3;
  bestEffort: MockProxy<BestEffort>;
  /** An object of the bucket as JSON (undefined when missing). */
  json(key: string): Record<string, unknown> | undefined;
  /** Put an object as JSON (another writer, e.g. the fast lane). */
  write(key: string, value: unknown): void;
  /** How many times the object was written (PutObject) since the bucket was made. */
  putCount(key: string): number;
}

/**
 * The state bucket over an in-memory S3 (objects given as JSON values), with best effort running its action; Config
 * from `env` (STATE_BUCKET set).
 */
export function bindMemoryStateStore(
  container: Container,
  objects: Record<string, unknown> = {},
  env: Record<string, string> = {}
): MemoryStateBucket {
  const bucket = new MemoryS3();
  const toText = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
  const writeDirect = (key: string, value: unknown) => {
    const text = toText(value);
    bucket.objects.set(key, { text, etag: `"${createHash('md5').update(text).digest('hex')}"` });
  };
  for (const [key, value] of Object.entries(objects)) writeDirect(key, value);
  const send = vi.spyOn(bucket, 'send');
  const aws = mock<AwsClients>();
  aws.s3.mockReturnValue(bucket as never);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  container.bind(Config).toInstance(new Config({ STATE_BUCKET: TEST_BUCKET, ...env }));
  container.bind(AwsClients).toInstance(aws);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(StateStore).toSelf();
  return {
    bucket,
    bestEffort,
    json: (key) => {
      const text = bucket.read(key);
      return text === null ? undefined : (JSON.parse(text) as Record<string, unknown>);
    },
    write: writeDirect,
    putCount: (key) =>
      send.mock.calls.filter(
        ([command]) => command.constructor.name === 'PutObjectCommand' && command.input?.Key === key
      ).length,
  };
}

/** What a WorkerSettings test works with: the real state, voice settings and zone; chat and pinned status mocked. */
export interface WorkerSettingsFixture extends MemoryStateBucket {
  state: WorkerState;
  session: MockProxy<Query>;
  chat: MockProxy<Chat>;
  pinned: MockProxy<PinnedStatus>;
  zone: OwnerTimeZone;
  voice: VoiceSettings;
}

/** Bind WorkerSettings on an in-memory bucket, with a live session (a mock query). */
export function bindWorkerSettingsMocks(
  container: Container,
  objects: Record<string, unknown> = {},
  env: Record<string, string> = {}
): WorkerSettingsFixture {
  const stateBucket = bindMemoryStateStore(container, objects, env);
  const fixture: WorkerSettingsFixture = {
    ...stateBucket,
    state: new WorkerState(),
    session: mock<Query>(),
    chat: mock<Chat>(),
    pinned: mock<PinnedStatus>(),
    zone: new OwnerTimeZone(container.get(Translator)),
    voice: new VoiceSettings(),
  };
  fixture.state.session = fixture.session;
  container.bind(WorkerState).toInstance(fixture.state);
  container.bind(Chat).toInstance(fixture.chat);
  container.bind(PinnedStatus).toInstance(fixture.pinned);
  container.bind(OwnerTimeZone).toInstance(fixture.zone);
  container.bind(VoiceSettings).toInstance(fixture.voice);
  container.bind(WorkerSettings).toSelf();
  return fixture;
}
