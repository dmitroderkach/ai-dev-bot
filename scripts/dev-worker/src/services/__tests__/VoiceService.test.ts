/** Ported from voice-transcribe.test.mjs (expectations unchanged; budget-pull.test.mjs: GeminiSpeechBudget.test.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceService } from '../VoiceService';
import { transcriptHedgeMs } from '../../utils/TranscriptGuard';
import {
  createVoiceService,
  isOauth,
  oauthAnswer,
  stubGoogleFetch,
  voiceFile,
} from './__mocks__/VoiceService.mock';

const OK = 200;
const TOO_MANY = 429;
const UNAVAILABLE = 503;
const BAD_REQUEST = 400;
const SECONDS = 2;
const MODEL = 'gemini-3.5-flash';

interface GeminiAnswer {
  status: number;
  text?: string;
}

/** Gemini answers in order (status, text); returns the models asked. */
function stubGemini(answers: GeminiAnswer[]): string[] {
  const models: string[] = [];
  stubGoogleFetch((url) => {
    models.push(/models\/([^:]+):generateContent/.exec(url)?.[1] ?? '?');
    const { status, text } = answers.shift() ?? { status: BAD_REQUEST };
    const body =
      status === OK
        ? { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }
        : { error: { message: 'Resource exhausted. Please try again later.' } };
    return new Response(JSON.stringify(body), { status });
  });
  return models;
}

describe('VoiceService', () => {
  let awsCalls: string[];
  let voice: VoiceService;

  beforeEach(() => {
    awsCalls = [];
    voice = createVoiceService(awsCalls);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('transcribe: an overloaded Gemini is asked once more and answers', async () => {
    const models = stubGemini([{ status: TOO_MANY }, { status: OK, text: 'hello there' }]);
    await expect(voice.transcribe(voiceFile(), 'audio/ogg', { seconds: SECONDS })).resolves.toBe(
      'hello there'
    );
    expect(models).toEqual([MODEL, MODEL]);
    expect(awsCalls).toEqual([]);
  });

  it('transcribe: Gemini still overloaded after the retry: AWS Transcribe takes it (no other Gemini model)', async () => {
    const models = stubGemini([{ status: TOO_MANY }, { status: UNAVAILABLE }]);
    await expect(voice.transcribe(voiceFile(), 'audio/ogg', { seconds: SECONDS })).rejects.toThrow(
      /no AWS in this test/
    );
    expect(models).toEqual([MODEL, MODEL]);
    expect(awsCalls[0]).toBe('upload');
  });

  it('transcribe: a non-overload error is not retried: straight to AWS Transcribe', async () => {
    const models = stubGemini([{ status: BAD_REQUEST }]);
    await expect(
      voice.transcribe(voiceFile(), 'audio/ogg', { seconds: SECONDS })
    ).rejects.toThrow();
    expect(models).toEqual([MODEL]);
    expect(awsCalls[0]).toBe('upload');
  });

  it('transcribe: a request that hangs: a second one and AWS Transcribe start next to it, the first text wins', async () => {
    vi.useFakeTimers();
    try {
      let asked = 0;
      const answers = vi.fn(async (url: string | URL | Request) => {
        if (isOauth(String(url))) return oauthAnswer();
        asked += 1;
        if (asked === 1) return new Promise<Response>(() => undefined);
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hello there' }] } }] })
        );
      });
      vi.stubGlobal('fetch', answers);
      const started = Date.now();
      const text = voice.transcribe(voiceFile(), 'audio/ogg', { seconds: SECONDS });
      const heard = text.then((value) => ({ value, ms: Date.now() - started }));
      await vi.runAllTimersAsync();
      expect(await heard).toEqual({
        value: 'hello there',
        ms: transcriptHedgeMs({ seconds: SECONDS }),
      });
      expect(asked).toBe(2);
      expect(awsCalls).toEqual(['upload']);
    } finally {
      vi.useRealTimers();
    }
  });
});
