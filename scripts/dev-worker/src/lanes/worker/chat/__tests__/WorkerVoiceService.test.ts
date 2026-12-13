import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { GeminiSpeechClient } from '../../../../clients/google/GeminiSpeechClient';
import { GoogleAuth } from '../../../../clients/google/GoogleAuth';
import { StateStore } from '../../../../clients/aws/StateStore';
import { TranscribeClient } from '../../../../clients/aws/TranscribeClient';
import { TtsClient } from '../../../../clients/google/TtsClient';
import { OpusEncoder } from '../../../../clients/audio/OpusEncoder';
import { BestEffort } from '../../../../core/BestEffort';
import { Chat } from '../../../../services/chat/Chat';
import { GeminiSpeechBudget } from '../../../../services/voice/GeminiSpeechBudget';
import { VoiceSettings } from '../../../../services/voice/VoiceSettings';
import { createTestContainer } from '../../../../test-utils';
import { IsolationRunner } from '../../isolation/IsolationRunner';
import type { WorkerPaths } from '../../session/WorkerPaths';
import { WorkerVoiceService } from '../WorkerVoiceService';
import { bindWorkerPaths, TEST_BUCKET } from '../../__tests__/__mocks__/WorkerPaths.mock';

const AUDIO = 'OggS voice bytes';
const SECRET = 'SECRET=1';
const KEY = 'transcribe/voice-1.ogg';

describe('WorkerVoiceService', () => {
  let voice: WorkerVoiceService;
  let paths: WorkerPaths;
  let isolation: MockProxy<IsolationRunner>;
  let store: MockProxy<StateStore>;

  beforeEach(() => {
    const container = createTestContainer();
    paths = bindWorkerPaths(container);
    isolation = mock<IsolationRunner>();
    store = mock<StateStore>();
    container.bind(IsolationRunner).toInstance(isolation);
    container.bind(StateStore).toInstance(store);
    for (const token of [
      Chat,
      VoiceSettings,
      GoogleAuth,
      GeminiSpeechClient,
      TtsClient,
      OpusEncoder,
      TranscribeClient,
      GeminiSpeechBudget,
      BestEffort,
    ])
      container.bind(token).toInstance(mock());
    container.bind(WorkerVoiceService).toSelf();
    voice = container.get(WorkerVoiceService);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads a voice message of Claude's inbox as a plain file", () => {
    const file = join(paths.home, 'voice.ogg');
    writeFileSync(file, AUDIO);

    expect(voice['readAudio'](file).toString()).toBe(AUDIO);
  });

  it('never reads through a symlink Claude planted', () => {
    const secret = join(paths.home, 'environ');
    const file = join(paths.home, 'voice.ogg');
    writeFileSync(secret, SECRET);
    symlinkSync(secret, file);

    expect(() => voice['readAudio'](file)).toThrow();
    expect(readFileSync(secret, 'utf8')).toBe(SECRET);
  });

  it("uploads the audio for AWS Transcribe as Claude's user, not with the worker's rights", async () => {
    const file = join(paths.home, 'voice.ogg');

    await voice['uploadAudio'](KEY, file);

    expect(isolation.awsClaude).toHaveBeenCalledWith(
      's3',
      'cp',
      file,
      `s3://${TEST_BUCKET}/${KEY}`,
      '--quiet'
    );
    expect(store.upload).not.toHaveBeenCalled();
  });
});
