import { vi, type Mock } from 'vitest';
import type { AwsClients } from '../../AwsClients';

/** The SDK `send` of each AWS service, as spies the tests script. */
export interface AwsSends {
  s3: Mock;
  sqs: Mock;
  lambda: Mock;
  secrets: Mock;
  transcribe: Mock;
  logs: Mock;
}

/** An AwsClients whose SDK clients are `{ send }` spies; the commands sent are the spies' first argument. */
export function createAwsClientsMock(): { aws: AwsClients; sends: AwsSends } {
  const sends: AwsSends = {
    s3: vi.fn(),
    sqs: vi.fn(),
    lambda: vi.fn(),
    secrets: vi.fn(),
    transcribe: vi.fn(),
    logs: vi.fn(),
  };
  const aws = {
    s3: () => ({ send: sends.s3 }),
    sqs: () => ({ send: sends.sqs }),
    lambda: () => ({ send: sends.lambda }),
    secrets: () => ({ send: sends.secrets }),
    transcribe: () => ({ send: sends.transcribe }),
    logs: () => ({ send: sends.logs }),
  } as unknown as AwsClients;
  return { aws, sends };
}

/** An error like the SDK's, with its HTTP status and attempt count. */
export function awsError(name: string, status: number, attempts = 1): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status, attempts } });
}
