import { inject, injectable } from '../../di/decorators';
import { GOOGLE } from '../../constants/google';
import { HttpClient } from '../../core/HttpClient';
import { GoogleApiError } from '../../errors/GoogleApiError';
import type { GeminiRequest, GeminiResult } from '../../types/google';
import { GoogleAuth } from './GoogleAuth';

/** The part of a generateContent answer the transcript needs. */
interface GenerateAnswer {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] };
    finishReason?: string;
  }[];
}

/**
 * Gemini on Vertex AI (`global`), the speech-to-text of voice messages: one generateContent call with the audio
 * inline. The caller sets the timeout (from the audio's length) and the attempts (how often an overloaded model is
 * asked again before the fallback). Thought parts are never taken as text. Failures throw GoogleApiError with the
 * HTTP status (429 / 5xx = overloaded).
 */
@injectable()
export class GeminiSpeechClient {
  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(GoogleAuth) private readonly auth: GoogleAuth
  ) {}

  public async generate(request: GeminiRequest): Promise<GeminiResult> {
    const { token, project } = await this.auth.accessToken();
    let answer: GenerateAnswer;
    try {
      const response = await this.http.request({
        method: 'POST',
        url: `${GOOGLE.VERTEX_BASE}/projects/${project}/locations/global/publishers/google/models/${request.model}:generateContent`,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: request.parts }],
          ...(request.generationConfig ? { generationConfig: request.generationConfig } : {}),
        }),
        timeoutMs: request.timeoutMs,
        attempts: request.attempts,
        service: 'Google',
        operation: 'generateContent',
      });
      answer = response.json<GenerateAnswer>();
    } catch (error) {
      throw GoogleApiError.from('generateContent', error);
    }
    const candidate = answer.candidates?.[0];
    // Text parts are pieces of one text (the SDKs' `response.text` joins them with nothing between): a separator
    // would split words. The time-coded segments of 2026-12-06 were inside the text (code + line break)
    const text = (candidate?.content?.parts ?? [])
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('')
      .trim();
    return { text, finishReason: candidate?.finishReason };
  }
}
