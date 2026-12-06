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
/** Voice messages in each supported language (long enough for the old runaway rule: 10+ English words in a row). */
const SPEECH = {
  ENGLISH:
    'Okay so please merge the pull request and then run the terraform plan for the stack again.',
  UKRAINIAN: 'Окей, тоді змерджи PR і запусти Terraform plan для стеку ще раз, будь ласка.',
} as const;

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
    ['en', 'It may be in English or Ukrainian, or a mix of them', '[inaudible]'],
    ['uk', 'It may be in Ukrainian or English, or a mix of them', '[нерозбірливо]'],
  ] as const)(
    'the Gemini transcription prompt in %s names every supported language',
    async (language, languages, unclear) => {
      const { voice, gemini, google } = world(language);
      google.serviceAccount.mockReturnValue({ project_id: 'p' } as never);
      await voice.transcribe(file, 'audio/ogg', { seconds: 2 });
      const parts = gemini.generate.mock.calls[0][0].parts as { text?: string }[];
      const prompt = parts.find((part) => part.text)?.text ?? '';
      expect(prompt).toContain(languages);
      expect(prompt).toContain('write it in the language spoken, never translate it');
      expect(prompt).toContain(`write ${unclear} instead of guessing`);
    }
  );

  it.each([
    ['uk', SPEECH.ENGLISH],
    ['en', SPEECH.UKRAINIAN],
  ] as const)(
    'a Gemini transcript in the other language is kept in a chat in %s (no AWS Transcribe)',
    async (language, text) => {
      const { voice, gemini, google, transcribe } = world(language);
      google.serviceAccount.mockReturnValue({ project_id: 'p' } as never);
      gemini.generate.mockResolvedValue({ text, finishReason: 'STOP' } as never);
      await expect(voice.transcribe(file, 'audio/ogg', { seconds: 5 })).resolves.toBe(text);
      expect(transcribe.transcribe).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['en', {}, ['en-US', 'uk-UA']],
    ['uk', {}, ['uk-UA', 'en-US']],
    // The module's input (default uk-UA) is only a regional variant of its own language
    ['en', { TRANSCRIBE_LANGUAGE: 'uk-UA' }, ['en-US', 'uk-UA']],
    ['en', { TRANSCRIBE_LANGUAGE: 'en-GB' }, ['en-GB', 'uk-UA']],
    ['uk', { TRANSCRIBE_LANGUAGE: 'en-GB' }, ['uk-UA', 'en-GB']],
    ['uk', { TRANSCRIBE_LANGUAGE: 'de-DE' }, ['uk-UA', 'en-US']],
  ] as const)('AWS Transcribe in %s with %j: %j', (language, env, codes) => {
    expect(world(language, { env }).voice.transcribeLanguages()).toEqual(codes);
  });

  it('the AWS Transcribe fallback gets every supported language to identify the spoken one', async () => {
    const { voice, transcribe } = world('uk');
    await expect(voice.transcribe(file, 'audio/ogg')).resolves.toBe('transcript');
    expect(transcribe.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ languages: ['uk-UA', 'en-US'] })
    );
  });

  it('the <voice> note asks for the summary in the chat language', () => {
    expect(voiceNote('English')).toContain('a short spoken summary in the chat language (English)');
    expect(voiceNote('Ukrainian')).toContain('written out as Ukrainian words');
  });
});
