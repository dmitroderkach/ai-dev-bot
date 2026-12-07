import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { inject, injectable } from '../../di/decorators';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import type { QueueMessage, QueueSendOptions } from '../../types/state';
import { awsAttempts, awsMessage } from '../../utils/AwsErrors';
import { AwsClients } from './AwsClients';

/** SQS (the worker's and the fast lane's FIFO queues): send, receive, delete; failures throw ExternalServiceError. */
@injectable()
export class QueueClient {
  constructor(@inject(AwsClients) private readonly aws: AwsClients) {}

  /** Send a message (FIFO: group and deduplication id). Returns its message id. */
  public async send(
    queueUrl: string,
    body: string,
    options: QueueSendOptions = {}
  ): Promise<string | undefined> {
    try {
      const out = await this.aws.sqs().send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: body,
          ...(options.groupId ? { MessageGroupId: options.groupId } : {}),
          ...(options.deduplicationId ? { MessageDeduplicationId: options.deduplicationId } : {}),
        })
      );
      return out.MessageId;
    } catch (error) {
      throw this.wrap('sendMessage', error);
    }
  }

  /** Receive up to `max` messages, long-polling up to `waitSeconds`. */
  public async receive(
    queueUrl: string,
    max: number,
    waitSeconds: number,
    visibilitySeconds?: number
  ): Promise<QueueMessage[]> {
    try {
      const out = await this.aws.sqs().send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: max,
          WaitTimeSeconds: waitSeconds,
          ...(visibilitySeconds !== undefined ? { VisibilityTimeout: visibilitySeconds } : {}),
        })
      );
      return (out.Messages ?? []).map((message) => ({
        body: message.Body ?? '',
        receiptHandle: message.ReceiptHandle ?? '',
        messageId: message.MessageId,
      }));
    } catch (error) {
      throw this.wrap('receiveMessage', error);
    }
  }

  public async delete(queueUrl: string, receiptHandle: string): Promise<void> {
    try {
      await this.aws
        .sqs()
        .send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
    } catch (error) {
      throw this.wrap('deleteMessage', error);
    }
  }

  private wrap(operation: string, error: unknown): ExternalServiceError {
    return new ExternalServiceError(
      `SQS ${operation}: ${awsMessage(error)}`,
      'SQS',
      operation,
      awsAttempts(error),
      error
    );
  }
}
