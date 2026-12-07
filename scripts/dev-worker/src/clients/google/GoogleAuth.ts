import { createSign } from 'node:crypto';
import { inject, injectable } from '../../di/decorators';
import { GOOGLE } from '../../constants/google';
import { Clock } from '../../core/Clock';
import { Config } from '../../core/Config';
import { HttpClient } from '../../core/HttpClient';
import { GoogleApiError } from '../../errors/GoogleApiError';
import type { GoogleAccessToken, ServiceAccountKey } from '../../types/google';

/** The OAuth token endpoint's answer. */
interface TokenAnswer {
  access_token?: string;
  expires_in?: number;
}

/**
 * Google Cloud credentials of the speech models. GOOGLE_TTS_API_KEY holds either a plain API key (Chirp 3 HD only) or
 * the JSON key of a service account (Vertex AI User, Service Usage Consumer): the account signs a JWT and trades it for
 * an access token, cached until GOOGLE.TOKEN_REFRESH_MARGIN_MS before it expires. Failures throw GoogleApiError.
 *
 * Env: GOOGLE_TTS_API_KEY.
 */
@injectable()
export class GoogleAuth {
  private readonly secret: string;
  private cached?: GoogleAccessToken;

  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(Config) config: Config,
    @inject(Clock) private readonly clock: Clock
  ) {
    this.secret = config.string('GOOGLE_TTS_API_KEY', '').trim();
  }

  /** Any Google credential is configured. */
  public get configured(): boolean {
    return this.secret !== '';
  }

  /** The service account JSON key, or null when the secret is a plain API key (or empty). */
  public serviceAccount(): ServiceAccountKey | null {
    return this.secret.startsWith('{') ? (JSON.parse(this.secret) as ServiceAccountKey) : null;
  }

  /** The plain API key, or null when the secret is a service account (or empty). */
  public apiKey(): string | null {
    return this.secret && !this.secret.startsWith('{') ? this.secret : null;
  }

  /** An access token of the service account (cached). */
  public async accessToken(): Promise<GoogleAccessToken> {
    const now = this.clock.now();
    if (this.cached && this.cached.expiresAt > now + GOOGLE.TOKEN_REFRESH_MARGIN_MS)
      return this.cached;
    const account = this.serviceAccount();
    if (!account)
      throw new GoogleApiError(
        'Google: GOOGLE_TTS_API_KEY is not a service account key',
        'oauth',
        1
      );
    const issued = Math.floor(now / 1000);
    const base64url = (value: string) => Buffer.from(value).toString('base64url');
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
      JSON.stringify({
        iss: account.client_email,
        scope: GOOGLE.SCOPE,
        aud: account.token_uri,
        iat: issued,
        exp: issued + GOOGLE.TOKEN_LIFETIME_S,
      })
    )}`;
    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(account.private_key, 'base64url');
    let answer: TokenAnswer;
    try {
      const response = await this.http.request({
        method: 'POST',
        url: account.token_uri,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${unsigned}.${signature}`,
        }).toString(),
        timeoutMs: GOOGLE.TIMEOUT_MS,
        service: 'Google',
        operation: 'oauth',
      });
      answer = response.json<TokenAnswer>();
    } catch (error) {
      throw GoogleApiError.from('oauth', error);
    }
    if (!answer.access_token) throw new GoogleApiError('Google OAuth: no token', 'oauth', 1);
    this.cached = {
      token: answer.access_token,
      project: account.project_id,
      expiresAt: now + (answer.expires_in ?? GOOGLE.TOKEN_LIFETIME_S) * 1000,
    };
    return this.cached;
  }

  /**
   * Headers of a Text-to-Speech or Pub/Sub request: the account's token (with its project for quota), else the API
   * key in a header (never in the URL: URLs end up in errors and logs). `oauthOnly`: Gemini voices and Pub/Sub need
   * the account.
   */
  public async headers(oauthOnly: boolean): Promise<Record<string, string>> {
    if (!this.configured)
      throw new GoogleApiError('Google: GOOGLE_TTS_API_KEY is not set', 'auth', 1);
    if (this.serviceAccount()) {
      const { token, project } = await this.accessToken();
      return { Authorization: `Bearer ${token}`, 'x-goog-user-project': project };
    }
    if (oauthOnly) {
      throw new GoogleApiError(
        'Google: this call needs a service account JSON key in google_tts_api_key',
        'auth',
        1
      );
    }
    return { 'X-Goog-Api-Key': this.apiKey() as string };
  }
}
