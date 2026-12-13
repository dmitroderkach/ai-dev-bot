import { inject, injectable } from '../../../di/decorators';
import { OpusEncoder } from '../../../clients/audio/OpusEncoder';
import { GeminiSpeechClient } from '../../../clients/google/GeminiSpeechClient';
import { GoogleAuth } from '../../../clients/google/GoogleAuth';
import { StateStore } from '../../../clients/aws/StateStore';
import { TranscribeClient } from '../../../clients/aws/TranscribeClient';
import { TtsClient } from '../../../clients/google/TtsClient';
import { BestEffort } from '../../../core/BestEffort';
import { Config } from '../../../core/Config';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { GeminiSpeechBudget } from '../../../services/voice/GeminiSpeechBudget';
import { VoiceService } from '../../../services/VoiceService';
import { VoiceSettings } from '../../../services/voice/VoiceSettings';
import { readPlainFile } from '../../../utils/Isolation';
import { IsolationRunner } from '../isolation/IsolationRunner';
import { WorkerPaths } from '../session/WorkerPaths';

/**
 * Voice in and out as the worker does it: a voice message is in Claude's inbox, so it is read only as a plain file
 * (never through a symlink Claude planted) and uploaded for AWS Transcribe by Claude's user.
 */
@injectable()
export class WorkerVoiceService extends VoiceService {
  constructor(
    @inject(Chat) chat: Chat,
    @inject(VoiceSettings) settings: VoiceSettings,
    @inject(StateStore) store: StateStore,
    @inject(GoogleAuth) google: GoogleAuth,
    @inject(GeminiSpeechClient) gemini: GeminiSpeechClient,
    @inject(TtsClient) tts: TtsClient,
    @inject(OpusEncoder) encoder: OpusEncoder,
    @inject(TranscribeClient) transcribeClient: TranscribeClient,
    @inject(GeminiSpeechBudget) budget: GeminiSpeechBudget,
    @inject(BestEffort) bestEffort: BestEffort,
    @inject(Translator) i18n: Translator,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory,
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(WorkerPaths) private readonly paths: WorkerPaths
  ) {
    super(
      chat,
      settings,
      store,
      google,
      gemini,
      tts,
      encoder,
      transcribeClient,
      budget,
      bestEffort,
      i18n,
      config,
      loggerFactory
    );
  }

  protected override readAudio(path: string): Buffer {
    return readPlainFile(path);
  }

  protected override async uploadAudio(key: string, path: string): Promise<void> {
    await this.isolation.awsClaude('s3', 'cp', path, `s3://${this.paths.bucket}/${key}`, '--quiet');
  }
}
