import { InvokeCommand } from '@aws-sdk/client-lambda';
import { inject, injectable } from '../../di/decorators';
import { ExternalServiceError } from '../../errors/ExternalServiceError';
import { awsAttempts, awsMessage } from '../../utils/AwsErrors';
import { AwsClients } from './AwsClients';

/**
 * Lambda invocations (dev-bot hand-overs, the dev-ops gate, a status refresh): a synchronous call returns the parsed
 * payload; a function error (the handler threw) and a failed call both throw ExternalServiceError.
 */
/** The status of an accepted asynchronous invoke. */
const ACCEPTED = 202;

@injectable()
export class LambdaInvoker {
  constructor(@inject(AwsClients) private readonly aws: AwsClients) {}

  /** Invoke and wait; the payload's JSON (null for an empty one). */
  public async invoke<T>(functionName: string, payload: unknown): Promise<T | null> {
    let out;
    try {
      out = await this.aws.lambda().send(
        new InvokeCommand({
          FunctionName: functionName,
          Payload: new TextEncoder().encode(JSON.stringify(payload)),
        })
      );
    } catch (error) {
      throw new ExternalServiceError(
        `Lambda ${functionName}: ${awsMessage(error)}`,
        'Lambda',
        'invoke',
        awsAttempts(error),
        error
      );
    }
    const text = out.Payload ? new TextDecoder().decode(out.Payload) : '';
    if (out.FunctionError) {
      throw new ExternalServiceError(
        `Lambda ${functionName}: ${out.FunctionError}: ${text.slice(0, 300)}`,
        'Lambda',
        'invoke',
        1
      );
    }
    return text ? (JSON.parse(text) as T) : null;
  }

  /** Invoke without waiting (InvocationType Event); anything but 202 Accepted throws. */
  public async invokeAsync(functionName: string, payload: unknown): Promise<void> {
    let status: number | undefined;
    try {
      ({ StatusCode: status } = await this.aws.lambda().send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: 'Event',
          Payload: new TextEncoder().encode(JSON.stringify(payload)),
        })
      ));
    } catch (error) {
      throw new ExternalServiceError(
        `Lambda ${functionName}: ${awsMessage(error)}`,
        'Lambda',
        'invokeAsync',
        awsAttempts(error),
        error
      );
    }
    if (status !== ACCEPTED) {
      throw new ExternalServiceError(
        `Lambda ${functionName}: invoke status ${status}`,
        'Lambda',
        'invokeAsync',
        1
      );
    }
  }
}
