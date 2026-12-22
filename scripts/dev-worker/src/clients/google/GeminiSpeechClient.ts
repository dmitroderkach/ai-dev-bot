import { inject, injectable } from '../../di/decorators';
import { GOOGLE } from '../../constants/google';
import { HttpClient } from '../../core/HttpClient';
import { GoogleApiError } from '../../errors/GoogleApiError';
import type {
  GeminiAudio,
  GeminiRequest,
  GeminiResult,
  GeminiSpeechRequest,
} from '../../types/google';
import { GoogleAuth } from './GoogleAuth';

/** One part of a generateContent answer: text (maybe a thought) or inline data (the audio of a TTS model). */
interface AnswerPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType?: string; data?: string };
}

/** The first candidate of a generateContent answer. */
interface AnswerCandidate {
  content?: { parts?: AnswerPart[] };
  finishReason?: string;
}

/** The part of a generateContent answer the transcript and the speech need. */
interface GenerateAnswer {
  candidates?: AnswerCandidate[];
}

/** How one generateContent call is sent. */
interface CallOptions {
  timeoutMs: number;
  attempts?: number;
  retryOnTimeout?: boolean;
  operation: string;
}

/**
 * Gemini on Vertex AI (`global`), the speech models of the voice: generateContent with the service account.
 * - `generate`: the speech-to-text of voice messages (the audio inline, a text answer). The caller sets the timeout
 *   (from the audio's length) and the attempts (how often an overloaded model is asked again before the fallback).
 *   Thought parts are never taken as text.
 * - `synthesize`: Gemini TTS (gemini-3.8-flash-tts / -flash-lite-tts; Google's migration guide off Cloud
 *   Text-to-Speech): the transcript as the part's text, the style in its `speechMetadata`, the voice and the language
 *   in `speechConfig`, an audio answer (a complete WAV file, 16-bit PCM, 24 kHz, mono). Its timeout grows with the
 *   text (speechTimeoutMs); a timeout is not retried (the caller's fallback comes sooner).
 * Failures throw GoogleApiError with the HTTP status (429 / 5xx = overloaded).
 */
@injectable()
export class GeminiSpeechClient {
  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(GoogleAuth) private readonly auth: GoogleAuth
  ) {}

  public async generate(request: GeminiRequest): Promise<GeminiResult> {
    const candidate = await this.call(
      request.model,
      {
        contents: [{ role: 'user', parts: request.parts }],
        ...(request.generationConfig ? { generationConfig: request.generationConfig } : {}),
      },
      {
        timeoutMs: request.timeoutMs,
        attempts: request.attempts,
        retryOnTimeout: request.retryOnTimeout,
        operation: 'generateContent',
      }
    );
    // Text parts are pieces of one text (the SDKs' `response.text` joins them with nothing between): a separator
    // would split words. The time-coded segments of 2026-12-06 were inside the text (code + line break)
    const text = (candidate?.content?.parts ?? [])
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('')
      .trim();
    return { text, finishReason: candidate?.finishReason };
  }

  /** The audio of `request.text` in a Gemini TTS voice; throws when the answer carries none. */
  public async synthesize(request: GeminiSpeechRequest): Promise<GeminiAudio> {
    const candidate = await this.call(
      request.model,
      {
        contents: [
          {
            role: 'user',
            parts: [{ text: request.text, speechMetadata: { style: request.style } }],
          },
        ],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            languageCode: request.languageCode,
            voiceConfig: { voice: request.voice },
          },
        },
      },
      { timeoutMs: speechTimeoutMs(request), retryOnTimeout: false, operation: 'synthesize' }
    );
    const audio = (candidate?.content?.parts ?? []).find((part) =>
      part.inlineData?.mimeType?.toLowerCase().startsWith('audio/')
    )?.inlineData;
    if (!audio?.data)
      throw new GoogleApiError(
        `Google synthesize: no audio (finishReason ${candidate?.finishReason ?? 'none'})`,
        'synthesize',
        1
      );
    return { data: Buffer.from(audio.data, 'base64'), mimeType: String(audio.mimeType) };
  }

  /** One generateContent call of `model`: the first candidate of its answer. */
  private async call(
    model: string,
    body: Record<string, unknown>,
    options: CallOptions
  ): Promise<AnswerCandidate | undefined> {
    const { token, project } = await this.auth.accessToken();
    try {
      const response = await this.http.request({
        method: 'POST',
        url: `${GOOGLE.VERTEX_BASE}/projects/${project}/locations/global/publishers/google/models/${model}:generateContent`,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        timeoutMs: options.timeoutMs,
        ...(options.attempts === undefined ? {} : { attempts: options.attempts }),
        ...(options.retryOnTimeout === undefined ? {} : { retryOnTimeout: options.retryOnTimeout }),
        service: 'Google',
        operation: options.operation,
      });
      return response.json<GenerateAnswer>().candidates?.[0];
    } catch (error) {
      throw GoogleApiError.from(options.operation, error);
    }
  }
}

/**
 * Gemini TTS generates about real time: a base plus an allowance per character, capped, and within the lane's limit
 * (`maxTimeoutMs`), yet never below Chirp's timeout (GOOGLE.TIMEOUT_MS).
 */
function speechTimeoutMs(request: GeminiSpeechRequest): number {
  const scaled =
    GOOGLE.TTS_GEMINI_TIMEOUT_BASE_MS + request.text.length * GOOGLE.TTS_GEMINI_MS_PER_CHAR;
  const limit = Math.min(
    GOOGLE.TTS_GEMINI_TIMEOUT_MAX_MS,
    request.maxTimeoutMs ?? GOOGLE.TTS_GEMINI_TIMEOUT_MAX_MS
  );
  return Math.max(GOOGLE.TIMEOUT_MS, Math.min(scaled, limit));
}
