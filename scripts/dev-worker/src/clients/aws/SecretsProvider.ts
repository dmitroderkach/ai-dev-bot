import { GetSecretValueCommand, PutSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { inject, injectable } from '../../di/decorators';
import { AWS } from '../../constants/aws';
import { Clock } from '../../core/Clock';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import { awsAttempts, awsMessage } from '../../utils/AwsErrors';
import { AwsClients } from './AwsClients';

/**
 * Secrets Manager reads, cached per process for AWS.SECRET_CACHE_MS, and writes of a new version (the values are never
 * logged).
 */
@injectable()
export class SecretsProvider {
  private readonly cache = new Map<string, { value: string; readAt: number }>();

  constructor(
    @inject(AwsClients) private readonly aws: AwsClients,
    @inject(Clock) private readonly clock: Clock
  ) {}

  /** The secret's string value. */
  public async get(secretId: string): Promise<string> {
    const cached = this.cache.get(secretId);
    if (cached && this.clock.now() - cached.readAt < AWS.SECRET_CACHE_MS) return cached.value;
    let value: string | undefined;
    try {
      value = (await this.aws.secrets().send(new GetSecretValueCommand({ SecretId: secretId })))
        .SecretString;
    } catch (error) {
      throw new ExternalServiceError(
        `Secrets Manager: ${awsMessage(error)}`,
        'SecretsManager',
        'getSecretValue',
        awsAttempts(error),
        error
      );
    }
    if (value === undefined) {
      throw new ExternalServiceError(
        'Secrets Manager: the secret has no string value',
        'SecretsManager',
        'getSecretValue',
        1
      );
    }
    this.cache.set(secretId, { value, readAt: this.clock.now() });
    return value;
  }

  /** Store a new version of the secret's string value (the cache then holds it). */
  public async put(secretId: string, value: string): Promise<void> {
    try {
      await this.aws
        .secrets()
        .send(new PutSecretValueCommand({ SecretId: secretId, SecretString: value }));
    } catch (error) {
      throw new ExternalServiceError(
        `Secrets Manager: ${awsMessage(error)}`,
        'SecretsManager',
        'putSecretValue',
        awsAttempts(error),
        error
      );
    }
    this.cache.set(secretId, { value, readAt: this.clock.now() });
  }

  /** One field of a JSON secret (undefined when absent). */
  public async field(secretId: string, name: string): Promise<string | undefined> {
    const parsed = JSON.parse(await this.get(secretId)) as Record<string, unknown>;
    const value = parsed[name];
    return value === undefined || value === null ? undefined : String(value);
  }
}
