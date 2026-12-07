import { inject, injectable } from '../../di/decorators';
import { GOOGLE } from '../../constants/google';
import { HttpClient } from '../../core/HttpClient';
import { GoogleApiError } from '../../errors/GoogleApiError';
import { TimeoutError } from '../../errors/TimeoutError';
import type { PubSubMessage } from '../../types/google';
import { GoogleAuth } from './GoogleAuth';

/** Google Pub/Sub pulls of a subscription (the speech budget figures), with the service account. */
@injectable()
export class PubSubClient {
  constructor(
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(GoogleAuth) private readonly auth: GoogleAuth
  ) {}

  /** The project of the service account (subscriptions are named projects/<project>/subscriptions/<id>). */
  public async project(): Promise<string> {
    return (await this.auth.accessToken()).project;
  }

  /**
   * Up to `max` messages of the subscription; an empty list when there are none. A pull with nothing queued may hold
   * the connection: no answer within `timeoutMs` counts as empty (one attempt, no retry).
   */
  public async pull(
    subscription: string,
    max: number,
    timeoutMs: number
  ): Promise<PubSubMessage[]> {
    try {
      const response = await this.post(`${subscription}:pull`, { maxMessages: max }, 'pull', {
        timeoutMs,
        attempts: 1,
      });
      return response.receivedMessages ?? [];
    } catch (error) {
      if (error instanceof GoogleApiError && error.cause instanceof TimeoutError) return [];
      throw error;
    }
  }

  public async acknowledge(subscription: string, ackIds: string[]): Promise<void> {
    if (ackIds.length) await this.post(`${subscription}:acknowledge`, { ackIds }, 'acknowledge');
  }

  private async post(
    path: string,
    body: unknown,
    operation: string,
    limits: { timeoutMs?: number; attempts?: number } = {}
  ): Promise<{ receivedMessages?: PubSubMessage[] }> {
    const headers = await this.auth.headers(true);
    try {
      const response = await this.http.request({
        method: 'POST',
        url: `${GOOGLE.PUBSUB_BASE}/${path}`,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        timeoutMs: limits.timeoutMs ?? GOOGLE.TIMEOUT_MS,
        attempts: limits.attempts,
        service: 'Google',
        operation,
      });
      return response.body ? response.json<{ receivedMessages?: PubSubMessage[] }>() : {};
    } catch (error) {
      throw GoogleApiError.from(operation, error);
    }
  }
}
