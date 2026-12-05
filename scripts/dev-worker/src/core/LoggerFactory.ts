import { inject, injectable } from '../di/decorators.js';
import { Logger } from './Logger.js';
import { LogSink } from './LogSink.js';

/**
 * Creates the Logger of a scope; injected into every class (`this.logger = loggerFactory.create('TelegramClient')`).
 */
@injectable()
export class LoggerFactory {
  constructor(@inject(LogSink) private readonly sink: LogSink) {}

  public create(scope: string): Logger {
    return new Logger(this.sink, scope);
  }
}
