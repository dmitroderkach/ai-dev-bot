import { beforeEach, describe, expect, it } from 'vitest';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { QueueClient } from '../QueueClient';
import { AwsClients } from '../AwsClients';
import { ExternalServiceError } from '../../../errors/ExternalServiceError';
import { createTestContainer } from '../../../test-utils';
import { awsError, createAwsClientsMock, type AwsSends } from './__mocks__/AwsClients.mock';

const QUEUE = 'https://sqs.example/q.fifo';
const THROTTLED = 400;
const MAX = 10;
const WAIT_SECONDS = 20;

describe('QueueClient', () => {
  let queue: QueueClient;
  let sends: AwsSends;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    container.bind(QueueClient).toSelf();
    queue = container.get<QueueClient>(QueueClient);
  });

  it('sends a FIFO message with its group and deduplication id', async () => {
    sends.sqs.mockResolvedValueOnce({ MessageId: 'm1' });
    await expect(
      queue.send(QUEUE, 'body', { groupId: 'chat', deduplicationId: 'd1' })
    ).resolves.toBe('m1');
    expect((sends.sqs.mock.calls[0][0] as SendMessageCommand).input).toEqual({
      QueueUrl: QUEUE,
      MessageBody: 'body',
      MessageGroupId: 'chat',
      MessageDeduplicationId: 'd1',
    });
  });

  it('receives messages', async () => {
    sends.sqs.mockResolvedValueOnce({
      Messages: [{ Body: 'b', ReceiptHandle: 'r', MessageId: 'm' }],
    });
    await expect(queue.receive(QUEUE, MAX, WAIT_SECONDS)).resolves.toEqual([
      { body: 'b', receiptHandle: 'r', messageId: 'm' },
    ]);
  });

  it('throws ExternalServiceError when SQS fails', async () => {
    sends.sqs.mockRejectedValueOnce(awsError('ThrottlingException', THROTTLED));
    await expect(queue.delete(QUEUE, 'r')).rejects.toMatchObject({
      constructor: ExternalServiceError,
      service: 'SQS',
      operation: 'deleteMessage',
    });
  });
});
