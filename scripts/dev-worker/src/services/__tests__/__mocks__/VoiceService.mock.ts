import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { BestEffort } from '../../../core/BestEffort';
import { Clock } from '../../../core/Clock';
import { Config } from '../../../core/Config';
import { HttpClient } from '../../../core/HttpClient';
import { GeminiSpeechClient } from '../../../clients/google/GeminiSpeechClient';
import { GoogleAuth } from '../../../clients/google/GoogleAuth';
import { PubSubClient } from '../../../clients/google/PubSubClient';
import { StateStore } from '../../../clients/aws/StateStore';
import type { Container } from '../../../di/container';
import { TranscribeClient } from '../../../clients/aws/TranscribeClient';
import { TtsClient } from '../../../clients/google/TtsClient';
import { OpusEncoder } from '../../../clients/audio/OpusEncoder';
import { Chat } from '../../chat/Chat';
import { GeminiSpeechBudget } from '../../voice/GeminiSpeechBudget';
import { OwnerTimeZone } from '../../chat/OwnerTimeZone';
import { VoiceService } from '../../VoiceService';
import { VoiceSettings } from '../../voice/VoiceSettings';
import { createTestContainer } from '../../../test-utils';

const OAUTH_URL = 'https://oauth2.example/token';
const KEY_BITS = 2048;
const AUDIO_BYTES = 3000;

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: KEY_BITS });

/** A Google service account key (signed by a throwaway RSA key) for GOOGLE_TTS_API_KEY. */
export const SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'speech@example.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: OAUTH_URL,
  project_id: 'speech-project',
});

/** The token endpoint's answer (any OAuth call). */
export const isOauth = (url: string): boolean => url.startsWith('https://oauth2.example/');
export const oauthAnswer = (): Response =>
  new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));

/** A voice message file on disk. */
export function voiceFile(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'voice-test-')), 'voice.oga');
  writeFileSync(path, Buffer.alloc(AUDIO_BYTES));
  return path;
}

/**
 * VoiceService and GeminiSpeechBudget with the real Google clients over the stubbed global fetch (the test stubs it)
 * and mocks for the rest; AWS (the state bucket upload, Transcribe) refuses and records each call in `awsCalls`.
 */
function voiceContainer(awsCalls: string[]): Container {
  const container = createTestContainer();
  const clock = mock<Clock>();
  clock.now.mockImplementation(() => Date.now());
  clock.sleep.mockResolvedValue(undefined);
  const store = mock<StateStore>();
  store.upload.mockImplementation(async () => {
    awsCalls.push('upload');
    throw new Error('no AWS in this test');
  });
  store.getJson.mockResolvedValue(null);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  const settings = mock<VoiceSettings>();
  settings.get.mockReturnValue({});
  container.bind(Config).toInstance(new Config({ GOOGLE_TTS_API_KEY: SERVICE_ACCOUNT }));
  container.bind(Clock).toInstance(clock);
  container.bind(HttpClient).toSelf();
  container.bind(GoogleAuth).toSelf();
  container.bind(GeminiSpeechClient).toSelf();
  container.bind(PubSubClient).toSelf();
  container.bind(StateStore).toInstance(store);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(VoiceSettings).toInstance(settings);
  container.bind(Chat).toInstance(mock<Chat>());
  container.bind(TtsClient).toInstance(mock<TtsClient>());
  container.bind(OpusEncoder).toInstance(mock<OpusEncoder>());
  container.bind(TranscribeClient).toInstance(mock<TranscribeClient>());
  container.bind(OwnerTimeZone).toInstance(mock<OwnerTimeZone>());
  container.bind(GeminiSpeechBudget).toSelf();
  container.bind(VoiceService).toSelf();
  return container;
}

/** VoiceService over the real Google clients (voiceContainer). */
export function createVoiceService(awsCalls: string[] = []): VoiceService {
  return voiceContainer(awsCalls).get<VoiceService>(VoiceService);
}

/** GeminiSpeechBudget over the real Google clients (voiceContainer). */
export function createSpeechBudget(): GeminiSpeechBudget {
  return voiceContainer([]).get<GeminiSpeechBudget>(GeminiSpeechBudget);
}

/** Stub fetch with a handler of the URL (OAuth answered first); returns the stub. */
export function stubGoogleFetch(handle: (url: string) => Response) {
  const spy = vi.fn(async (url: string | URL | Request) =>
    isOauth(String(url)) ? oauthAnswer() : handle(String(url))
  );
  vi.stubGlobal('fetch', spy);
  return spy;
}
