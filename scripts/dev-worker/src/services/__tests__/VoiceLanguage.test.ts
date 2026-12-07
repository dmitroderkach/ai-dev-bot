import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mock, type MockProxy } from 'vitest-mock-extended';
import { GeminiSpeechClient } from '../../clients/google/GeminiSpeechClient';
import { GoogleAuth } from '../../clients/google/GoogleAuth';
import { PubSubClient } from '../../clients/google/PubSubClient';
import { StateStore } from '../../clients/aws/StateStore';
import { TranscribeClient } from '../../clients/aws/TranscribeClient';
import { TtsClient } from '../../clients/google/TtsClient';
import { LANGUAGE_PROFILES, LANGUAGES, type Language } from '../../constants/i18n';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import type { Logger } from '../../core/Logger';
import { LoggerFactory } from '../../core/LoggerFactory';
import { GOOGLE } from '../../constants/google';
import { Translator } from '../../i18n/Translator';
import {
  createMockLogger,
  createMockLoggerFactory,
  createTestContainer,
  registerTestLanguage,
  TEST_LANGUAGE,
} from '../../test-utils';
import { Chat } from '../chat/Chat';
import { OwnerTimeZone } from '../chat/OwnerTimeZone';
import { GeminiSpeechBudget } from '../voice/GeminiSpeechBudget';
import { voiceNote, VoiceService } from '../VoiceService';
import { VoiceSettings } from '../voice/VoiceSettings';
import { voiceFile } from './__mocks__/VoiceService.mock';

const AUDIO = Buffer.from('OggS');
const LANE_ROOM_MS = 100_000;
const CLOCK_SLACK_MS = 1_000;
/** Voice messages in each supported language (long enough for the old runaway rule: 10+ English words in a row). */
const SPEECH = {
  ENGLISH:
    'Okay so please merge the pull request and then run the terraform plan for the stack again.',
  UKRAINIAN: 'Окей, тоді змерджи PR і запусти Terraform plan для стеку ще раз, будь ласка.',
} as const;

/** The AWS Transcribe codes of every registered language, `first` first (the registry's codes, none hard-coded). */
function transcribeCodes(
  first: Language,
  variant: Partial<Record<Language, string>> = {}
): string[] {
  return [first, ...LANGUAGES.filter((language) => language !== first)].map(
    (language) => variant[language] ?? LANGUAGE_PROFILES[language].transcribeLanguage
  );
}

/** The transcription prompt Gemini got. */
function promptOf(gemini: MockProxy<GeminiSpeechClient>): string {
  const parts = gemini.generate.mock.calls[0][0].parts as { text?: string }[];
  return parts.find((part) => part.text)?.text ?? '';
}

interface World {
  voice: VoiceService;
  tts: MockProxy<TtsClient>;
  gemini: MockProxy<GeminiSpeechClient>;
  transcribe: MockProxy<TranscribeClient>;
  google: MockProxy<GoogleAuth>;
  logger: MockProxy<Logger>;
}

/** VoiceService in a chat language, the voice model `voiceModel`, the env given. */
function world(
  language: Language,
  { voiceModel = 'chirp3', env = {} }: { voiceModel?: string; env?: Record<string, string> } = {}
): World {
  const container = createTestContainer();
  const logger = createMockLogger();
  container.bind(LoggerFactory).toInstance(createMockLoggerFactory(logger));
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
  container.bind(GeminiSpeechBudget).toSelf();
  container.bind(VoiceService).toSelf();
  return {
    voice: container.get<VoiceService>(VoiceService),
    tts,
    gemini,
    transcribe,
    google,
    logger,
  };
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

  it('the Gemini transcription prompt is the same in every chat language (its unclear marker aside): every supported language in the registry order, no time codes', async () => {
    const prompts = new Map<Language, string>();
    for (const [language, unclear] of [
      ['en', '[inaudible]'],
      ['uk', '[нерозбірливо]'],
      ['pl', '[niewyraźnie]'],
    ] as const) {
      const { voice, gemini, google } = world(language);
      google.serviceAccount.mockReturnValue({ project_id: 'p' } as never);
      await voice.transcribe(file, 'audio/ogg', { seconds: 2 });
      const prompt = promptOf(gemini);
      expect(prompt).toContain(`write ${unclear} instead of guessing`);
      prompts.set(language, prompt.replace(/write \S+ instead of guessing/u, ''));
    }
    expect(new Set(prompts.values()).size).toBe(1);
    const prompt = prompts.get('uk') ?? '';
    const names = LANGUAGES.map((code) => LANGUAGE_PROFILES[code].englishName);
    expect(prompt).toContain(`It may be in any of these languages: ${names.join(', ')}, or a mix`);
    expect(prompt).toContain('write it in the language spoken, never translate it');
    expect(prompt).toContain(
      'plain continuous text: no timestamps or time codes, no speaker labels, no line per segment, never split a word'
    );
    expect(prompt).toContain('Leave out filler sounds');
  });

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
    ['en', {}, {}],
    ['uk', {}, {}],
    // TRANSCRIBE_LANGUAGE is only a regional variant of its own language
    ['en', { TRANSCRIBE_LANGUAGE: 'uk-UA' }, {}],
    ['en', { TRANSCRIBE_LANGUAGE: 'en-GB' }, { en: 'en-GB' }],
    ['uk', { TRANSCRIBE_LANGUAGE: 'en-GB' }, { en: 'en-GB' }],
    ['uk', { TRANSCRIBE_LANGUAGE: 'de-DE' }, {}],
  ] as const)(
    'AWS Transcribe in %s with %j: every language, the variant %j',
    (language, env, variant) => {
      const codes = world(language, { env }).voice.transcribeLanguages();
      expect(codes).toEqual(transcribeCodes(language, variant));
      expect(codes[0]).toBe(
        variant[language as keyof typeof variant] ?? LANGUAGE_PROFILES[language].transcribeLanguage
      );
    }
  );

  it('the registry codes: en-US and uk-UA', () => {
    expect(transcribeCodes('en')).toEqual(expect.arrayContaining(['en-US', 'uk-UA']));
  });

  it('the AWS Transcribe fallback gets every supported language to identify the spoken one', async () => {
    const { voice, transcribe } = world('uk');
    await expect(voice.transcribe(file, 'audio/ogg')).resolves.toBe('transcript');
    expect(transcribe.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ languages: transcribeCodes('uk') })
    );
  });

  it('a synthesis is logged with its model, characters and ms', async () => {
    const { voice, logger } = world('pl', { voiceModel: 'flash31' });
    await voice.synthesize('Dzień dobry', 'Kore', 'flash31');
    expect(logger.info).toHaveBeenCalledWith('voice-synthesize', {
      timing: 'voice-synthesize',
      model: 'flash31',
      chars: 'Dzień dobry'.length,
      ms: expect.any(Number),
    });
  });

  it('Gemini-TTS gets no limit in the worker, the room before the lane deadline in the fast lane', async () => {
    const { voice, tts } = world('pl', { voiceModel: 'flash31' });
    await voice.synthesize('tekst', 'Kore', 'flash31');
    expect(tts.synthesize.mock.calls[0]?.[0].maxTimeoutMs).toBeUndefined();
    const deadline = Date.now() + LANE_ROOM_MS;
    voice.setSpeechDeadline(deadline);
    await voice.synthesize('tekst', 'Kore', 'flash31');
    const maxTimeoutMs = tts.synthesize.mock.calls[1]?.[0].maxTimeoutMs ?? 0;
    // The room for the Chirp fallback is kept before the deadline
    expect(maxTimeoutMs).toBeLessThanOrEqual(LANE_ROOM_MS - GOOGLE.TIMEOUT_MS);
    expect(maxTimeoutMs).toBeGreaterThan(LANE_ROOM_MS - GOOGLE.TIMEOUT_MS - CLOCK_SLACK_MS);
    // Chirp keeps its own fixed timeout
    await voice.synthesize('tekst', 'Kore', 'chirp3');
    expect(tts.synthesize.mock.calls[2]?.[0].maxTimeoutMs).toBeUndefined();
  });

  it('the <voice> note asks for the summary in the chat language', () => {
    expect(voiceNote('English')).toContain('a short spoken summary in the chat language (English)');
    expect(voiceNote('Ukrainian')).toContain('written out as Ukrainian words');
  });

  describe('a language added to the registry (no code change)', () => {
    let unregister: () => void;

    beforeEach(() => {
      unregister = registerTestLanguage();
    });

    afterEach(() => unregister());

    it('speaks with its TTS code and Chirp 3 HD voice', async () => {
      const { voice, tts } = world(TEST_LANGUAGE.CODE);
      await voice.synthesize('text', 'Aoede');
      expect(tts.synthesize).toHaveBeenCalledWith({
        text: 'text',
        languageCode: TEST_LANGUAGE.TTS,
        voiceName: `${TEST_LANGUAGE.TTS}-Chirp3-HD-Aoede`,
      });
    });

    it('the transcription prompt names it after the others (the registry order) in every chat language', async () => {
      for (const language of [TEST_LANGUAGE.CODE, 'en'] as const) {
        const { voice, gemini, google } = world(language);
        google.serviceAccount.mockReturnValue({ project_id: 'p' } as never);
        await voice.transcribe(file, 'audio/ogg', { seconds: 2 });
        const prompt = promptOf(gemini);
        expect(prompt).toContain(`, ${TEST_LANGUAGE.ENGLISH_NAME}, or a mix of them`);
        expect(prompt).toContain(`${TEST_LANGUAGE.MIXED_SPEECH})`);
      }
    });

    it('AWS Transcribe identifies it among the options', async () => {
      expect(world('uk').voice.transcribeLanguages()).toContain(TEST_LANGUAGE.TRANSCRIBE);
      const { voice, transcribe } = world(TEST_LANGUAGE.CODE);
      await voice.transcribe(file, 'audio/ogg');
      const codes = transcribeCodes(TEST_LANGUAGE.CODE);
      expect(codes.slice(0, 2)).toEqual([TEST_LANGUAGE.TRANSCRIBE, 'en-US']);
      expect(codes).toContain('uk-UA');
      expect(transcribe.transcribe).toHaveBeenCalledWith(
        expect.objectContaining({ languages: codes })
      );
    });
  });
});
