import { beforeEach, describe, expect, it } from 'vitest';
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { LambdaInvoker } from '../LambdaInvoker';
import { AwsClients } from '../AwsClients';
import { ExternalServiceError } from '../../../errors/ExternalServiceError';
import { createTestContainer } from '../../../test-utils';
import { awsError, createAwsClientsMock, type AwsSends } from './__mocks__/AwsClients.mock';

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const FORBIDDEN = 403;

describe('LambdaInvoker', () => {
  let lambda: LambdaInvoker;
  let sends: AwsSends;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    container.bind(LambdaInvoker).toSelf();
    lambda = container.get<LambdaInvoker>(LambdaInvoker);
  });

  it('returns the parsed payload', async () => {
    sends.lambda.mockResolvedValueOnce({ Payload: encode({ ok: true }) });
    await expect(lambda.invoke('fn', { action: 'x' })).resolves.toEqual({ ok: true });
    const input = (sends.lambda.mock.calls[0][0] as InvokeCommand).input;
    expect(new TextDecoder().decode(input.Payload as Uint8Array)).toBe('{"action":"x"}');
  });

  it('throws when the function itself failed', async () => {
    sends.lambda.mockResolvedValueOnce({
      FunctionError: 'Unhandled',
      Payload: encode({ errorMessage: 'boom' }),
    });
    await expect(lambda.invoke('fn', {})).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it('throws when the call fails', async () => {
    sends.lambda.mockRejectedValueOnce(awsError('AccessDeniedException', FORBIDDEN));
    await expect(lambda.invokeAsync('fn', {})).rejects.toMatchObject({
      service: 'Lambda',
      operation: 'invokeAsync',
    });
    expect(sends.lambda).toHaveBeenCalledTimes(1);
  });
});
