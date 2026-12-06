// .mjs, not TypeScript: loader.mjs resolves the SDK to it in the lane process under test (plain node, no TS loader).
/**
 * Fake @aws-sdk/client-transcribe (integration tests): a batch job that ends at once. Each call is recorded (`transcribe`,
 * with the job's media, format and language settings); the job reads its audio from the directory bucket (the voice
 * fallback uploads it there first), so a missing upload fails the job as it would on AWS. The transcript file is served
 * by the fetch fake (TRANSCRIPT_HOST); its text and the job's outcome come from $INTEGRATION_ROOT/transcribe.json
 * ({ "transcript", "failureReason" }).
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { record } from './record.mjs';

const require = createRequire(import.meta.url);
const bucket = require('./s3-dir.cjs');

/** Where the fake job's transcript file is (fetch.mjs answers it). */
export const TRANSCRIPT_HOST = 's3.eu-central-1.amazonaws.com';
export const TRANSCRIPT_PREFIX = '/aws-transcribe-golden/';

class Command {
  constructor(input) {
    this.input = input ?? {};
  }
}
export class StartTranscriptionJobCommand extends Command {}
export class GetTranscriptionJobCommand extends Command {}
export class DeleteTranscriptionJobCommand extends Command {}

function script() {
  const file = join(process.env.INTEGRATION_ROOT ?? '/nonexistent', 'transcribe.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}

/** Jobs of this process: name → the media key it was started with. */
const jobs = new Map();

export class TranscribeClient {
  constructor(config = {}) {
    this.config = config;
  }

  async send(command) {
    const input = command.input;
    if (command instanceof StartTranscriptionJobCommand) {
      record('transcribe', {
        op: 'start',
        job: input.TranscriptionJobName,
        media: input.Media?.MediaFileUri,
        format: input.MediaFormat,
        identifyLanguage: input.IdentifyLanguage,
        languageOptions: input.LanguageOptions,
        languageCode: input.LanguageCode,
      });
      jobs.set(input.TranscriptionJobName, String(input.Media?.MediaFileUri ?? ''));
      return { TranscriptionJob: { TranscriptionJobStatus: 'IN_PROGRESS' } };
    }
    if (command instanceof GetTranscriptionJobCommand) {
      const name = input.TranscriptionJobName;
      const media = jobs.get(name) ?? '';
      const key = media.replace(/^s3:\/\/[^/]+\//, '');
      const { failureReason } = script();
      const failed = failureReason || !bucket.get(key);
      record('transcribe', { op: 'get', job: name, status: failed ? 'FAILED' : 'COMPLETED' });
      if (failed) {
        return {
          TranscriptionJob: {
            TranscriptionJobStatus: 'FAILED',
            FailureReason: failureReason ?? `The media file ${media} does not exist`,
          },
        };
      }
      return {
        TranscriptionJob: {
          TranscriptionJobStatus: 'COMPLETED',
          Transcript: {
            TranscriptFileUri: `https://${TRANSCRIPT_HOST}${TRANSCRIPT_PREFIX}${name}.json`,
          },
        },
      };
    }
    if (command instanceof DeleteTranscriptionJobCommand) {
      record('transcribe', { op: 'delete', job: input.TranscriptionJobName });
      jobs.delete(input.TranscriptionJobName);
      return {};
    }
    throw new Error(`integration Transcribe fake: ${command.constructor.name} is not supported`);
  }
}

/** The transcript file of a finished job (fetch.mjs): Transcribe's JSON shape. */
export function transcriptFile() {
  const { transcript = 'golden transcribe transcript' } = script();
  return { results: { transcripts: [{ transcript }] } };
}
