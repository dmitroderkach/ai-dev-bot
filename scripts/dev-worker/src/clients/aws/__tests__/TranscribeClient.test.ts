import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeleteTranscriptionJobCommand,
  StartTranscriptionJobCommand,
} from '@aws-sdk/client-transcribe';
import { TranscribeClient } from '../TranscribeClient';
import { AwsClients } from '../AwsClients';
import { Clock } from '../../../core/Clock';
import { HttpClient } from '../../../core/HttpClient';
import { AWS } from '../../../constants/aws';
import { ExternalServiceError } from '../../../errors/ExternalServiceError';
import { createTestContainer, stubFetch } from '../../../test-utils';
import { createAwsClientsMock, type AwsSends } from './__mocks__/AwsClients.mock';
import { createInstantClock } from '../../__tests__/__mocks__/clock.mock';

const START = 1_000_000;
const OK = 200;
const JOB = {
  name: 'proj-voice-1',
  mediaUri: 's3://b/inbox/a.ogg',
  format: 'ogg',
  languages: ['uk-UA', 'en-US'],
};
const status = (TranscriptionJobStatus: string, extra: Record<string, unknown> = {}) => ({
  TranscriptionJob: { TranscriptionJobStatus, ...extra },
});

describe('TranscribeClient', () => {
  let transcribe: TranscribeClient;
  let sends: AwsSends;
  let clock: ReturnType<typeof createInstantClock>;

  beforeEach(() => {
    const mocked = createAwsClientsMock();
    sends = mocked.sends;
    clock = createInstantClock(START);
    const container = createTestContainer();
    container.bind(AwsClients).toInstance(mocked.aws);
    container.bind(Clock).toInstance(clock);
    container.bind(HttpClient).toSelf();
    container.bind(TranscribeClient).toSelf();
    transcribe = container.get<TranscribeClient>(TranscribeClient);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('polls until the job completes, reads the transcript and deletes the job', async () => {
    sends.transcribe
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(status('IN_PROGRESS'))
      .mockResolvedValueOnce(
        status('COMPLETED', { Transcript: { TranscriptFileUri: 'https://t.example/x' } })
      )
      .mockResolvedValueOnce({});
    stubFetch([
      {
        status: OK,
        body: JSON.stringify({ results: { transcripts: [{ transcript: ' привіт ' }] } }),
      },
    ]);
    await expect(transcribe.transcribe(JOB)).resolves.toBe('привіт');
    expect((sends.transcribe.mock.calls[0][0] as StartTranscriptionJobCommand).input).toMatchObject(
      {
        TranscriptionJobName: JOB.name,
        Media: { MediaFileUri: JOB.mediaUri },
      }
    );
    expect(clock.sleep).toHaveBeenCalledWith(AWS.TRANSCRIBE_POLL_MS);
    expect(sends.transcribe.mock.calls[3][0]).toBeInstanceOf(DeleteTranscriptionJobCommand);
  });

  it('identifies the language among the options (the speech may be in any supported language)', async () => {
    sends.transcribe.mockResolvedValueOnce({}).mockResolvedValueOnce(status('FAILED'));
    await expect(transcribe.transcribe(JOB)).rejects.toThrow(ExternalServiceError);
    const input = (sends.transcribe.mock.calls[0][0] as StartTranscriptionJobCommand).input;
    expect(input).toMatchObject({ IdentifyLanguage: true, LanguageOptions: JOB.languages });
    expect(input.LanguageCode).toBeUndefined();
  });

  it('one language: its LanguageCode (language identification takes at least two options)', async () => {
    sends.transcribe.mockResolvedValueOnce({}).mockResolvedValueOnce(status('FAILED'));
    await expect(transcribe.transcribe({ ...JOB, languages: ['uk-UA'] })).rejects.toThrow(
      ExternalServiceError
    );
    const input = (sends.transcribe.mock.calls[0][0] as StartTranscriptionJobCommand).input;
    expect(input.LanguageCode).toBe('uk-UA');
    expect(input.IdentifyLanguage).toBeUndefined();
    expect(input.LanguageOptions).toBeUndefined();
  });

  it('throws when the job fails and still deletes it', async () => {
    sends.transcribe
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(status('FAILED', { FailureReason: 'bad audio' }))
      .mockResolvedValueOnce({});
    await expect(transcribe.transcribe(JOB)).rejects.toThrow('bad audio');
    expect(sends.transcribe.mock.calls[2][0]).toBeInstanceOf(DeleteTranscriptionJobCommand);
  });

  it('gives up after the timeout', async () => {
    sends.transcribe.mockResolvedValueOnce({}).mockResolvedValue(status('IN_PROGRESS'));
    await expect(transcribe.transcribe(JOB)).rejects.toBeInstanceOf(ExternalServiceError);
    expect(clock.now() - START).toBeGreaterThan(AWS.TRANSCRIBE_TIMEOUT_MS);
  });
});
