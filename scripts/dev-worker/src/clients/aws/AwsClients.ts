import { CloudWatchLogsClient as SdkLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SQSClient } from '@aws-sdk/client-sqs';
import { TranscribeClient as SdkTranscribeClient } from '@aws-sdk/client-transcribe';
import { inject, injectable } from '../../di/decorators';
import { AWS } from '../../constants/aws';
import { Config } from '../../core/Config';

/**
 * The AWS SDK clients of a process, created on first use with the process's region and one retry policy (the SDK's
 * standard mode: network errors, 5xx and throttling, AWS.MAX_ATTEMPTS attempts). Credentials come from the role (the
 * worker task's or the Lambda's). Tests bind a mock instead.
 *
 * Env: AWS_REGION (default: the SDK's own resolution).
 */
@injectable()
export class AwsClients {
  private readonly region: string | undefined;
  private s3Client?: S3Client;
  private sqsClient?: SQSClient;
  private lambdaClient?: LambdaClient;
  private secretsClient?: SecretsManagerClient;
  private transcribeClient?: SdkTranscribeClient;
  private logsClient?: SdkLogsClient;

  constructor(@inject(Config) config: Config) {
    this.region = config.string('AWS_REGION');
  }

  private get options() {
    return { region: this.region, maxAttempts: AWS.MAX_ATTEMPTS };
  }

  public s3(): S3Client {
    this.s3Client ??= new S3Client(this.options);
    return this.s3Client;
  }

  public sqs(): SQSClient {
    this.sqsClient ??= new SQSClient(this.options);
    return this.sqsClient;
  }

  public lambda(): LambdaClient {
    this.lambdaClient ??= new LambdaClient(this.options);
    return this.lambdaClient;
  }

  public secrets(): SecretsManagerClient {
    this.secretsClient ??= new SecretsManagerClient(this.options);
    return this.secretsClient;
  }

  public transcribe(): SdkTranscribeClient {
    this.transcribeClient ??= new SdkTranscribeClient(this.options);
    return this.transcribeClient;
  }

  public logs(): SdkLogsClient {
    this.logsClient ??= new SdkLogsClient(this.options);
    return this.logsClient;
  }
}
