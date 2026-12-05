import { beforeEach, describe, expect, it } from 'vitest';
import { SecretsProvider } from '../SecretsProvider';
import { AwsClients } from '../AwsClients';
import { Clock } from '../../core/Clock';
import { AWS } from '../../constants/aws';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import { createTestContainer } from '../../test-utils';
import { createAwsClientsMock, type AwsSends } from './__mocks__/AwsClients.mock';
import { createInstantClock } from './__mocks__/clock.mock';

const START = 1_000_000;

describe('SecretsProvider', () => {
  let secrets: SecretsProvider;
  let sends: AwsSends;
  let clock: ReturnType<typeof createInstantClock>;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    clock = createInstantClock(START);
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    container.bind(Clock).toInstance(clock);
    container.bind(SecretsProvider).toSelf();
    secrets = container.get<SecretsProvider>(SecretsProvider);
  });

  it('reads a field of a JSON secret and caches the secret', async () => {
    sends.secrets.mockResolvedValue({ SecretString: '{"a":"1","b":2}' });
    await expect(secrets.field('s', 'a')).resolves.toBe('1');
    await expect(secrets.field('s', 'b')).resolves.toBe('2');
    await expect(secrets.field('s', 'missing')).resolves.toBeUndefined();
    expect(sends.secrets).toHaveBeenCalledTimes(1);
  });

  it('reads again once the cache expired', async () => {
    sends.secrets.mockResolvedValue({ SecretString: 'v' });
    await secrets.get('s');
    await clock.sleep(AWS.SECRET_CACHE_MS);
    await secrets.get('s');
    expect(sends.secrets).toHaveBeenCalledTimes(2);
  });

  it('refuses a secret without a string value', async () => {
    sends.secrets.mockResolvedValueOnce({});
    await expect(secrets.get('s')).rejects.toBeInstanceOf(ExternalServiceError);
  });
});
