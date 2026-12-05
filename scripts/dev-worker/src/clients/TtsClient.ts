import { inject, injectable } from '../di/decorators';
import { GOOGLE } from '../constants/google';
import { HttpClient } from '../core/HttpClient';
import { GoogleApiError } from '../errors/GoogleApiError';
import type { TtsRequest } from '../types/google';
import { GoogleAuth } from './GoogleAuth';

/**
 * Google Cloud Text-to-Speech: OGG/Opus audio of a text, in a Chirp 3 HD voice (API key or service account) or a
 * Gemini-TTS voice (`modelName` and a style `prompt`; service account only). Failures throw GoogleApiError.
 */
@injectable()
export class TtsClient {
  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(GoogleAuth) private readonly auth: GoogleAuth
  ) {}

  public async synthesize(request: TtsRequest): Promise<Buffer> {
    const gemini = Boolean(request.modelName);
    const headers = await this.auth.headers(gemini);
    let audio: string | undefined;
    try {
      const response = await this.http.request({
        method: 'POST',
        url: GOOGLE.TTS_URL,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          input: gemini ? { text: request.text, prompt: request.prompt } : { text: request.text },
          voice: {
            languageCode: request.languageCode,
            name: request.voiceName,
            ...(gemini ? { modelName: request.modelName } : {}),
          },
          audioConfig: { audioEncoding: 'OGG_OPUS' },
        }),
        timeoutMs: GOOGLE.TIMEOUT_MS,
        service: 'Google',
        operation: 'synthesize',
      });
      audio = response.json<{ audioContent?: string }>().audioContent;
    } catch (error) {
      throw GoogleApiError.from('synthesize', error);
    }
    if (!audio) throw new GoogleApiError('Google synthesize: no audio', 'synthesize', 1);
    return Buffer.from(audio, 'base64');
  }
}
