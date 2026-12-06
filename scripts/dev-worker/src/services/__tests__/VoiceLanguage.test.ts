import { writeFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { GeminiSpeechClient } from '../../clients/GeminiSpeechClient';
import { GoogleAuth } from '../../clients/GoogleAuth';
import { PubSubClient } from '../../clients/PubSubClient';
import { StateStore } from '../../clients/StateStore';
import { TranscribeClient } from '../../clients/TranscribeClient';
import { TtsClient } from '../../clients/TtsClient';
import type { Language } from '../../constants/i18n';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import { Translator } from '../../i18n/Translator';
import { createTestContainer } from '../../test-utils';
import { Chat } from '../Chat';
import { OwnerTimeZone } from '../OwnerTimeZone';
import { voiceNote, VoiceService } from '../VoiceService';
import { VoiceSettings } from '../VoiceSettings';
import { voiceFile } from './__mocks__/VoiceService.mock';

const AUDIO = Buffer.from('OggS');

interface World {
  voice: VoiceService;
  tts: MockProxy<TtsClient>;
  gemini: MockProxy<GeminiSpeechClient>;
  transcribe: MockProxy<TranscribeClient>;
  google: MockProxy<GoogleAuth>;
}

/** VoiceService in a chat language, the voice model `voiceModel`, the env given. */
function world(
  language: Language,
  { voiceModel = 'chirp3', env = {} }: { voiceModel?: string; env?: Record<string, string> } = {}
): World {
  const container = createTestContainer();
  container.get<Translator>(Translator).setLanguage(language);
  const tts = mock<TtsClient>();
  tts.synthesize.mockResolvedValue(AUDIO);
  const gemini = mock<GeminiSpeechClient>();
  gemini.generate.mockResolvedValue({ text: 'transcript', finishReason: 'STOP' } as never);
  const transcribe = mock<TranscribeClient>();
  transcribe.transcribe.mockResolvedValue('transcript');
  const google = mock<GoogleAuth>();
  const store = mock<StateStore>();
  store.getJson.mockResolvedValue(null);
  const bestEffort = mock<BestEffort>();
  bestEffort.run.mockImplementation((_call, action) => action());
  const settings = mock<VoiceSettings>();
  settings.get.mockReturnValue({ voiceModel });
  container.bind(Config).toInstance(new Config({ TTS_MONTHLY_BUDGET_USD: '10', ...env }));
  container.bind(TtsClient).toInstance(tts);
  container.bind(GeminiSpeechClient).toInstance(gemini);
  container.bind(TranscribeClient).toInstance(transcribe);
  container.bind(GoogleAuth).toInstance(google);
  container.bind(PubSubClient).toInstance(mock<PubSubClient>());
  container.bind(StateStore).toInstance(store);
  container.bind(BestEffort).toInstance(bestEffort);
  container.bind(VoiceSettings).toInstance(settings);
  container.bind(Chat).toInstance(mock<Chat>());
  container.bind(OwnerTimeZone).toInstance(mock<OwnerTimeZone>());
  container.bind(VoiceService).toSelf();
  return { voice: container.get<VoiceService>(VoiceService), tts, gemini, transcribe, google };
}

describe('voice in the chat language', () => {
  let file: string;

  beforeEach(() => {
    file = voiceFile();
    writeFileSync(file, AUDIO);
  });

  it('English (the default): an en-US Chirp 3 HD voice', async () => {
    const { voice, tts } = world('en');
    await voice.synthesize('Hello', 'Aoede');
    expect(tts.synthesize).toHaveBeenCalledWith({
      text: 'Hello',
      languageCode: 'en-US',
      voiceName: 'en-US-Chirp3-HD-Aoede',
    });
  });

  it('Ukrainian: the uk-UA Chirp 3 HD voice as before', async () => {
    const { voice, tts } = world('uk');
    await voice.synthesize('Привіт', 'Aoede');
    expect(tts.synthesize).toHaveBeenCalledWith({
      text: 'Привіт',
      languageCode: 'uk-UA',
      voiceName: 'uk-UA-Chirp3-HD-Aoede',
    });
  });

  it.each([
    ['en', 'en-US', 'Read this English text aloud'],
    ['uk', 'uk-UA', 'Read this Ukrainian text aloud'],
  ] as const)(
    'Gemini-TTS in %s: the language code and a style prompt of that language',
    async (language, code, prompt) => {
      const { voice, tts } = world(language, { voiceModel: 'flash' });
      await voice.synthesize('text', 'Kore', 'flash');
      const request = tts.synthesize.mock.calls[0]?.[0];
      if (!request) return expect.fail('no speech request');
      expect(request.languageCode).toBe(code);
      expect(request.voiceName).toBe('Kore');
      expect(request.prompt).toContain(prompt);
    }
  );

  it.each([
    ['en', 'It is mostly English', '[inaudible]'],
    ['uk', 'It is mostly Ukrainian', '[нерозбірливо]'],
  ] as const)('the Gemini transcription prompt in %s', async (language, mostly, unclear) => {
    const { voice, gemini, google } = world(language);
    google.serviceAccount.mockReturnValue({ project_id: 'p' } as never);
    await voice.transcribe(file, 'audio/ogg', { seconds: 2 });
    const parts = gemini.generate.mock.calls[0][0].parts as { text?: string }[];
    const prompt = parts.find((part) => part.text)?.text ?? '';
    expect(prompt).toContain(mostly);
    expect(prompt).toContain(`write ${unclear} instead of guessing`);
  });

  it.each([
    ['en', {}, 'en-US'],
    ['uk', {}, 'uk-UA'],
    // The module's input (default uk-UA) is only a regional variant of the chat language
    ['en', { TRANSCRIBE_LANGUAGE: 'uk-UA' }, 'en-US'],
    ['en', { TRANSCRIBE_LANGUAGE: 'en-GB' }, 'en-GB'],
    ['uk', { TRANSCRIBE_LANGUAGE: 'uk-UA' }, 'uk-UA'],
  ] as const)('AWS Transcribe in %s with %j: %s', (language, env, code) => {
    expect(world(language, { env }).voice.transcribeLanguage()).toBe(code);
  });

  it('the <voice> note asks for the summary in the chat language', () => {
    expect(voiceNote('English')).toContain('a short spoken summary in the chat language (English)');
    expect(voiceNote('Ukrainian')).toContain('written out as Ukrainian words');
  });
});
