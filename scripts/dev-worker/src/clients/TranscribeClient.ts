import {
  DeleteTranscriptionJobCommand,
  GetTranscriptionJobCommand,
  StartTranscriptionJobCommand,
  type MediaFormat,
  type LanguageCode,
} from '@aws-sdk/client-transcribe';
import { inject, injectable } from '../di/decorators';
import { AWS } from '../constants/aws';
import { Clock } from '../core/Clock';
import { HttpClient } from '../core/HttpClient';
import { ExternalServiceError } from '../errors/ExternalServiceError';
import type { TranscribeJob } from '../types/state';
import { awsAttempts, awsMessage } from '../utils/AwsErrors';
import { AwsClients } from './AwsClients';

/** The transcript file of a finished job. */
interface TranscriptFile {
  results?: { transcripts?: { transcript: string }[] };
}

/**
 * AWS Transcribe (the voice fallback when Gemini cannot transcribe): one batch job for an audio file already in the
 * state bucket, polled until it ends (AWS.TRANSCRIBE_TIMEOUT_MS), its transcript read, the job deleted. The caller
 * uploads and removes the audio. Failures throw ExternalServiceError (service Transcribe).
 */
@injectable()
export class TranscribeClient {
  constructor(
    @inject(AwsClients) private readonly aws: AwsClients,
    @inject(HttpClient) private readonly http: HttpClient,
    @inject(Clock) private readonly clock: Clock
  ) {}

  /** The text of the audio; the job is deleted afterwards whatever happened (a failed delete is only logged by the SDK). */
  public async transcribe(job: TranscribeJob): Promise<string> {
    try {
      await this.send('startTranscriptionJob', () =>
        this.aws.transcribe().send(
          new StartTranscriptionJobCommand({
            TranscriptionJobName: job.name,
            Media: { MediaFileUri: job.mediaUri },
            MediaFormat: job.format as MediaFormat,
            LanguageCode: job.language as LanguageCode,
          })
        )
      );
      const started = this.clock.now();
      for (;;) {
        const out = await this.send('getTranscriptionJob', () =>
          this.aws
            .transcribe()
            .send(new GetTranscriptionJobCommand({ TranscriptionJobName: job.name }))
        );
        const status = out.TranscriptionJob?.TranscriptionJobStatus;
        if (status === 'COMPLETED')
          return await this.transcript(out.TranscriptionJob?.Transcript?.TranscriptFileUri);
        if (status === 'FAILED') {
          throw new ExternalServiceError(
            `Transcribe: ${out.TranscriptionJob?.FailureReason ?? 'failed'}`,
            'Transcribe',
            'job',
            1
          );
        }
        if (this.clock.now() - started > AWS.TRANSCRIBE_TIMEOUT_MS) {
          throw new ExternalServiceError('Transcribe: timed out', 'Transcribe', 'job', 1);
        }
        await this.clock.sleep(AWS.TRANSCRIBE_POLL_MS);
      }
    } finally {
      await this.deleteJob(job.name);
    }
  }

  private async transcript(uri: string | undefined): Promise<string> {
    if (!uri)
      throw new ExternalServiceError(
        'Transcribe: no transcript file',
        'Transcribe',
        'transcript',
        1
      );
    const response = await this.http.request({
      url: uri,
      service: 'Transcribe',
      operation: 'transcript',
    });
    return (response.json<TranscriptFile>().results?.transcripts ?? [])
      .map((item) => item.transcript)
      .join(' ')
      .trim();
  }

  private async deleteJob(name: string): Promise<void> {
    try {
      await this.aws
        .transcribe()
        .send(new DeleteTranscriptionJobCommand({ TranscriptionJobName: name }));
    } catch {
      // A job left behind expires by itself (Transcribe keeps jobs 90 days, no cost); the transcript is what matters
      return;
    }
  }

  private async send<T>(operation: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw new ExternalServiceError(
        `Transcribe ${operation}: ${awsMessage(error)}`,
        'Transcribe',
        operation,
        awsAttempts(error),
        error
      );
    }
  }
}
