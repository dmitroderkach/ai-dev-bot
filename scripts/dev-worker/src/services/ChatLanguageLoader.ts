import { StateStore } from '../clients/aws/StateStore';
import type { Language } from '../constants/i18n';
import type { Logger } from '../core/Logger';
import { LoggerFactory } from '../core/LoggerFactory';
import { inject, injectable } from '../di/decorators';
import { AppRuntimeError } from '../errors/AppRuntimeError';
import { Translator } from '../i18n/Translator';
import type { SettingsFile } from '../types/settings';
import { awsMessage } from '../utils/AwsErrors';
import { resolveSettings, SETTINGS_KEY } from '../utils/Settings';

/**
 * The chat language of a process that only reads the owner's settings (the workflows' CLIs: the on-call report, the
 * Claude Code update's report and merge request): `shared.language` of state/settings.json in the state bucket (what
 * /language writes; the one source of the chat language), resolved as both lanes resolve it (resolveSettings: a
 * missing file or key, or an unknown code, is the default language), set on the Translator.
 *
 * The workflows run with the stack's ci role, which may only GetObject that one key (modules/stack/ci_oidc.tf; no
 * s3:ListBucket): S3 answers a key that does not exist with 403 AccessDenied there, so AccessDenied counts as missing
 * (the gate's gate_common.StateStore does the same, access_denied_is_missing). Any other failure (no credentials, a
 * wrong bucket, the network, a file that is not JSON) throws, naming the object and the cause: never another language
 * silently.
 *
 * Env: STATE_BUCKET (StateStore), AWS_REGION.
 */
@injectable()
export class ChatLanguageLoader {
  private readonly logger: Logger;

  constructor(
    @inject(StateStore) private readonly store: StateStore,
    @inject(Translator) private readonly i18n: Translator,
    @inject(LoggerFactory) loggerFactory: LoggerFactory
  ) {
    this.logger = loggerFactory.create('ChatLanguageLoader');
  }

  /** Read the owner's chat language and set it on the Translator; returns it. */
  public async load(): Promise<Language> {
    let file: SettingsFile | null;
    try {
      file = await this.store.getJson<SettingsFile>(SETTINGS_KEY);
    } catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error;
      throw new AppRuntimeError(
        `chat language: cannot read s3://${this.store.bucketName}/${SETTINGS_KEY} (${awsMessage(cause)})`,
        error
      );
    }
    const language = resolveSettings(file, null).shared.language;
    this.i18n.setLanguage(language);
    this.logger.info('chat language', { language, settings: file ? 'read' : 'none' });
    return language;
  }
}
