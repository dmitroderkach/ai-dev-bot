import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuth } from '../GoogleAuth';
import { GeminiSpeechClient } from '../GeminiSpeechClient';
import { TtsClient } from '../TtsClient';
import { PubSubClient } from '../PubSubClient';
import { Clock } from '../../../core/Clock';
import { Config } from '../../../core/Config';
import { HttpClient } from '../../../core/HttpClient';
import { GOOGLE } from '../../../constants/google';
import { GoogleApiError } from '../../../errors/GoogleApiError';
import { TimeoutError } from '../../../errors/TimeoutError';
import { createTestContainer, stubFetch, timeoutError } from '../../../test-utils';
import { createInstantClock } from '../../__tests__/__mocks__/clock.mock';
import { createTestPrivateKey, jwtClaims } from '../../__tests__/__mocks__/keys.mock';

const START = 1_700_000_000_000;
const OK = 200;
const TOO_MANY = 429;
const UNAVAILABLE = 503;
const TOKEN_TTL_S = 3600;
const PROJECT = 'speech-project';
const TOKEN_URI = 'https://oauth2.example/token';
const tokenAnswer = {
  status: OK,
  body: JSON.stringify({ access_token: 'at-1', expires_in: TOKEN_TTL_S }),
};
const headersOf = (spy: ReturnType<typeof stubFetch>, call: number) =>
  spy.mock.calls[call][1]?.headers as Record<string, string>;
const bodyOf = (spy: ReturnType<typeof stubFetch>, call: number) =>
  JSON.parse(String(spy.mock.calls[call][1]?.body)) as Record<string, unknown>;

let privateKey: string;

beforeAll(() => {
  privateKey = createTestPrivateKey();
});

function containerWith(secret: string) {
  const container = createTestContainer();
  container.bind(Config).toInstance(new Config({ GOOGLE_TTS_API_KEY: secret }));
  container.bind(Clock).toInstance(createInstantClock(START));
  container.bind(HttpClient).toSelf();
  container.bind(GoogleAuth).toSelf();
  container.bind(GeminiSpeechClient).toSelf();
  container.bind(TtsClient).toSelf();
  container.bind(PubSubClient).toSelf();
  return container;
}

const serviceAccount = () =>
  JSON.stringify({
    client_email: 'sa@x',
    private_key: privateKey,
    token_uri: TOKEN_URI,
    project_id: PROJECT,
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GoogleAuth', () => {
  it('signs a JWT for the token and caches the token', async () => {
    const auth = containerWith(serviceAccount()).get<GoogleAuth>(GoogleAuth);
    const spy = stubFetch([tokenAnswer]);
    await expect(auth.accessToken()).resolves.toMatchObject({ token: 'at-1', project: PROJECT });
    await auth.accessToken();
    expect(spy).toHaveBeenCalledTimes(1);
    const assertion = new URLSearchParams(String(spy.mock.calls[0][1]?.body)).get(
      'assertion'
    ) as string;
    expect(jwtClaims(assertion)).toMatchObject({
      iss: 'sa@x',
      aud: TOKEN_URI,
      scope: GOOGLE.SCOPE,
    });
  });

  it('sends a plain API key in a header, never in the URL', async () => {
    const auth = containerWith('api-key-1').get<GoogleAuth>(GoogleAuth);
    await expect(auth.headers(false)).resolves.toEqual({ 'X-Goog-Api-Key': 'api-key-1' });
  });

  it('refuses an OAuth-only call with a plain API key', async () => {
    const auth = containerWith('api-key-1').get<GoogleAuth>(GoogleAuth);
    await expect(auth.headers(true)).rejects.toBeInstanceOf(GoogleApiError);
  });

  it('refuses when nothing is configured', async () => {
    const auth = containerWith('').get<GoogleAuth>(GoogleAuth);
    expect(auth.configured).toBe(false);
    await expect(auth.headers(false)).rejects.toBeInstanceOf(GoogleApiError);
  });
});

describe('GeminiSpeechClient', () => {
  let gemini: GeminiSpeechClient;

  beforeEach(() => {
    gemini = containerWith(serviceAccount()).get<GeminiSpeechClient>(GeminiSpeechClient);
  });

  it('joins the text parts and skips thoughts', async () => {
    const answer = {
      candidates: [
        {
          content: { parts: [{ text: 'a', thought: true }, { text: ' привіт ' }] },
          finishReason: 'STOP',
        },
      ],
    };
    const spy = stubFetch([tokenAnswer, { status: OK, body: JSON.stringify(answer) }]);
    const result = await gemini.generate({
      model: 'm',
      parts: [{ text: 'x' }],
      timeoutMs: 1,
      attempts: 1,
    });
    expect(result).toEqual({ text: 'привіт', finishReason: 'STOP' });
    expect(String(spy.mock.calls[1][0])).toBe(
      `${GOOGLE.VERTEX_BASE}/projects/${PROJECT}/locations/global/publishers/google/models/m:generateContent`
    );
  });

  it('throws with the status and Google message when overloaded', async () => {
    const overloaded = {
      status: TOO_MANY,
      body: JSON.stringify({ error: { message: 'Resource exhausted' } }),
    };
    stubFetch([tokenAnswer, overloaded]);
    const error = await gemini
      .generate({ model: 'm', parts: [], timeoutMs: 1, attempts: 1 })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ constructor: GoogleApiError, status: TOO_MANY });
    expect((error as Error).message).toContain('Resource exhausted');
  });
});

const LONG_CHARS = 4000;
const SHORT_CHARS = 100;
const DEADLINE_ROOM_MS = 50_000;

/**
 * The timeout of one synthesize call that times out (the TimeoutError behind the GoogleApiError) and how many calls it
 * made after the token.
 */
async function timedOut(
  synthesize: (text: string, maxTimeoutMs?: number) => Promise<unknown>,
  { text, maxTimeoutMs }: { text: string; maxTimeoutMs?: number }
): Promise<{ timeoutMs: number; calls: number }> {
  const spy = stubFetch([tokenAnswer, { throws: timeoutError() }, { throws: timeoutError() }]);
  const error = await synthesize(text, maxTimeoutMs).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GoogleApiError);
  const cause = (error as GoogleApiError).cause;
  expect(cause).toBeInstanceOf(TimeoutError);
  return { timeoutMs: (cause as TimeoutError).timeoutMs, calls: spy.mock.calls.length - 1 };
}

/** A Gemini TTS answer: the audio part (base64) after a text part, as Vertex AI may send it. */
const WAV_BYTES = Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt ', 'latin1');
const speechAnswer = (finishReason = 'STOP') => ({
  status: OK,
  body: JSON.stringify({
    candidates: [
      {
        content: {
          role: 'model',
          parts: [
            { text: '' },
            { inlineData: { mimeType: 'audio/wav', data: WAV_BYTES.toString('base64') } },
          ],
        },
        finishReason,
      },
    ],
  }),
});
const SPEECH = {
  model: 'gemini-3.8-flash-lite-tts',
  text: 'Привіт',
  style: 'calm',
  languageCode: 'uk-UA',
  voice: 'Aoede',
} as const;

describe('GeminiSpeechClient.synthesize (Gemini TTS on Vertex AI)', () => {
  let gemini: GeminiSpeechClient;

  beforeEach(() => {
    gemini = containerWith(serviceAccount()).get<GeminiSpeechClient>(GeminiSpeechClient);
  });

  it("generateContent of the model with the account's token: the text, its style, the voice and language, audio only", async () => {
    const spy = stubFetch([tokenAnswer, speechAnswer()]);
    await gemini.synthesize({ ...SPEECH });
    expect(String(spy.mock.calls[1][0])).toBe(
      `${GOOGLE.VERTEX_BASE}/projects/${PROJECT}/locations/global/publishers/google/models/${SPEECH.model}:generateContent`
    );
    expect(headersOf(spy, 1)).toMatchObject({ Authorization: 'Bearer at-1' });
    expect(bodyOf(spy, 1)).toEqual({
      contents: [
        {
          role: 'user',
          parts: [{ text: SPEECH.text, speechMetadata: { style: SPEECH.style } }],
        },
      ],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { languageCode: SPEECH.languageCode, voiceConfig: { voice: SPEECH.voice } },
      },
    });
  });

  it('the audio part of the answer, decoded, with its MIME type', async () => {
    stubFetch([tokenAnswer, speechAnswer()]);
    await expect(gemini.synthesize({ ...SPEECH })).resolves.toEqual({
      data: WAV_BYTES,
      mimeType: 'audio/wav',
    });
  });

  it('an answer without audio throws with its finish reason', async () => {
    const blocked = {
      status: OK,
      body: JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }),
    };
    stubFetch([tokenAnswer, blocked]);
    const error = await gemini.synthesize({ ...SPEECH }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GoogleApiError);
    expect((error as Error).message).toBe('Google synthesize: no audio (finishReason SAFETY)');
  });

  it("an error answer throws with Google's message and status", async () => {
    const refused = {
      status: 404,
      body: JSON.stringify({ error: { message: 'Publisher Model was not found' } }),
    };
    stubFetch([tokenAnswer, refused]);
    const error = await gemini.synthesize({ ...SPEECH }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      constructor: GoogleApiError,
      status: 404,
      operation: 'synthesize',
    });
    expect((error as Error).message).toContain('Publisher Model was not found');
  });

  it('the timeout grows with the text, capped and within the lane deadline; one attempt only on a timeout', async () => {
    // A new client each time: each call asks for its token first
    const synthesize = (text: string, maxTimeoutMs?: number) =>
      containerWith(serviceAccount())
        .get<GeminiSpeechClient>(GeminiSpeechClient)
        .synthesize({ ...SPEECH, text, ...(maxTimeoutMs === undefined ? {} : { maxTimeoutMs }) });
    await expect(timedOut(synthesize, { text: 'x'.repeat(SHORT_CHARS) })).resolves.toEqual({
      timeoutMs: GOOGLE.TTS_GEMINI_TIMEOUT_BASE_MS + SHORT_CHARS * GOOGLE.TTS_GEMINI_MS_PER_CHAR,
      calls: 1,
    });
    await expect(timedOut(synthesize, { text: 'x'.repeat(LONG_CHARS) })).resolves.toEqual({
      timeoutMs: GOOGLE.TTS_GEMINI_TIMEOUT_MAX_MS,
      calls: 1,
    });
    // The lane's deadline is closer than the cap
    await expect(
      timedOut(synthesize, { text: 'x'.repeat(LONG_CHARS), maxTimeoutMs: DEADLINE_ROOM_MS })
    ).resolves.toEqual({ timeoutMs: DEADLINE_ROOM_MS, calls: 1 });
    // No room left: never shorter than Chirp's timeout
    await expect(
      timedOut(synthesize, { text: 'x'.repeat(LONG_CHARS), maxTimeoutMs: 0 })
    ).resolves.toEqual({ timeoutMs: GOOGLE.TIMEOUT_MS, calls: 1 });
  });

  it('still retries an unavailable model (503)', async () => {
    const spy = stubFetch([tokenAnswer, { status: UNAVAILABLE, body: '{}' }, speechAnswer()]);
    await expect(gemini.synthesize({ ...SPEECH })).resolves.toMatchObject({ data: WAV_BYTES });
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('TtsClient', () => {
  it('asks Chirp 3 HD with the API key', async () => {
    const tts = containerWith('api-key-1').get<TtsClient>(TtsClient);
    const spy = stubFetch([
      { status: OK, body: JSON.stringify({ audioContent: Buffer.from('ogg').toString('base64') }) },
    ]);
    const audio = await tts.synthesize({
      text: 't',
      languageCode: 'uk-UA',
      voiceName: 'uk-UA-Chirp3-HD-Aoede',
    });
    expect(audio.toString()).toBe('ogg');
    expect(headersOf(spy, 0)['X-Goog-Api-Key']).toBe('api-key-1');
    expect(bodyOf(spy, 0)).toMatchObject({
      input: { text: 't' },
      voice: { name: 'uk-UA-Chirp3-HD-Aoede' },
    });
  });

  it('asks Chirp 3 HD with the account token too (and its project for quota)', async () => {
    const tts = containerWith(serviceAccount()).get<TtsClient>(TtsClient);
    const spy = stubFetch([
      tokenAnswer,
      { status: OK, body: JSON.stringify({ audioContent: 'AA==' }) },
    ]);
    await tts.synthesize({ text: 't', languageCode: 'uk-UA', voiceName: 'uk-UA-Chirp3-HD-Aoede' });
    expect(headersOf(spy, 1)).toMatchObject({
      Authorization: 'Bearer at-1',
      'x-goog-user-project': PROJECT,
    });
    expect(bodyOf(spy, 1)).toEqual({
      input: { text: 't' },
      voice: { languageCode: 'uk-UA', name: 'uk-UA-Chirp3-HD-Aoede' },
      audioConfig: { audioEncoding: 'OGG_OPUS' },
    });
  });

  it('Chirp 3 HD: the fixed timeout whatever the length, one attempt only on a timeout', async () => {
    const tts = containerWith(serviceAccount()).get<TtsClient>(TtsClient);
    await expect(
      timedOut((text) => tts.synthesize({ text, languageCode: 'pl-PL', voiceName: 'v' }), {
        text: 'x'.repeat(LONG_CHARS),
      })
    ).resolves.toEqual({ timeoutMs: GOOGLE.TIMEOUT_MS, calls: 1 });
  });

  it('throws when Google returns no audio', async () => {
    const tts = containerWith('api-key-1').get<TtsClient>(TtsClient);
    stubFetch([{ status: OK, body: '{}' }]);
    await expect(
      tts.synthesize({ text: 't', languageCode: 'uk-UA', voiceName: 'v' })
    ).rejects.toBeInstanceOf(GoogleApiError);
  });
});

describe('PubSubClient', () => {
  let pubsub: PubSubClient;
  const SUBSCRIPTION = `projects/${PROJECT}/subscriptions/budget`;
  const MAX = 100;
  const PULL_TIMEOUT_MS = 10;

  beforeEach(() => {
    pubsub = containerWith(serviceAccount()).get<PubSubClient>(PubSubClient);
  });

  it('pulls messages', async () => {
    const received = [{ ackId: 'a1', message: { data: 'e30=' } }];
    stubFetch([tokenAnswer, { status: OK, body: JSON.stringify({ receivedMessages: received }) }]);
    await expect(pubsub.pull(SUBSCRIPTION, MAX, PULL_TIMEOUT_MS)).resolves.toEqual(received);
  });

  it('counts a pull with no answer in time as empty, without a retry', async () => {
    const spy = stubFetch([tokenAnswer, { throws: timeoutError() }]);
    await expect(pubsub.pull(SUBSCRIPTION, MAX, PULL_TIMEOUT_MS)).resolves.toEqual([]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('acknowledges nothing when there is nothing', async () => {
    const spy = stubFetch([]);
    await pubsub.acknowledge(SUBSCRIPTION, []);
    expect(spy).not.toHaveBeenCalled();
  });
});
