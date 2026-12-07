import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inject, injectable } from '../../../di/decorators';
import { TelegramClient } from '../../../clients/telegram/TelegramClient';
import { Config } from '../../../core/Config';
import { LoggerFactory } from '../../../core/LoggerFactory';
import { Translator } from '../../../i18n/Translator';
import { Chat } from '../../../services/chat/Chat';
import { isPlainFile } from '../../../utils/Isolation';
import { IsolationRunner } from '../isolation/IsolationRunner';
import { WorkerPaths } from '../session/WorkerPaths';

/**
 * The owner's chat as the worker uses it: files to send are read with Claude's rights (they are in Claude's home), and
 * the files Claude leaves in its outbox go to the chat after each answer.
 */
@injectable()
export class WorkerChat extends Chat {
  constructor(
    @inject(TelegramClient) telegram: TelegramClient,
    @inject(Config) config: Config,
    @inject(LoggerFactory) loggerFactory: LoggerFactory,
    @inject(IsolationRunner) private readonly isolation: IsolationRunner,
    @inject(WorkerPaths) private readonly paths: WorkerPaths,
    @inject(Translator) i18n: Translator
  ) {
    super(telegram, config, loggerFactory, i18n);
  }

  /**
   * Send the files Claude left in the outbox, oldest first; each is moved to the outbox's `sent/` afterwards (a failed
   * upload is said in the chat by sendFile and the file is moved all the same, so it is not sent again and again).
   */
  public async flushOutbox(): Promise<void> {
    const { outboxDir, outboxSentDir } = this.paths;
    if (!existsSync(outboxDir)) return;
    const files = readdirSync(outboxDir)
      .map((name) => join(outboxDir, name))
      // Plain files only: a symlink there would be read with the worker's rights
      .filter((path) => isPlainFile(path))
      .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
    for (const path of files) {
      try {
        await this.sendFile(path);
      } catch (error) {
        this.logger.warn('outbox send failed', { error });
      }
      mkdirSync(outboxSentDir, { recursive: true });
      renameSync(
        path,
        join(outboxSentDir, `${Date.now()}-${path.slice(path.lastIndexOf('/') + 1)}`)
      );
    }
  }

  protected override async readFile(path: string): Promise<Uint8Array> {
    return this.isolation.claudeRead(path);
  }
}
