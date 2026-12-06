import { inject, injectable } from '../../di/decorators';
import { GeminiSpeechClient } from '../../clients/GeminiSpeechClient';
import { GoogleAuth } from '../../clients/GoogleAuth';
import { PubSubClient } from '../../clients/PubSubClient';
import { StateStore } from '../../clients/StateStore';
import { TranscribeClient } from '../../clients/TranscribeClient';
import { TtsClient } from '../../clients/TtsClient';
import { BestEffort } from '../../core/BestEffort';
import { Config } from '../../core/Config';
import { LoggerFactory } from '../../core/LoggerFactory';
import { Translator } from '../../i18n/Translator';
import { Chat } from '../../services/Chat';
import { OwnerTimeZone } from '../../services/OwnerTimeZone';
import { VoiceService } from '../../services/VoiceService';
import { VoiceSettings } from '../../services/VoiceSettings';
import { readPlainFile } from '../../utils/Isolation';
import { IsolationRunner } from './IsolationRunner';
import { WorkerPaths } from './WorkerPaths';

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
    @inject(PubSubClient) pubsub: PubSubClient,
    @inject(TranscribeClient) transcribeClient: TranscribeClient,
    @inject(OwnerTimeZone) zone: OwnerTimeZone,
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
      pubsub,
      transcribeClient,
      zone,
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
