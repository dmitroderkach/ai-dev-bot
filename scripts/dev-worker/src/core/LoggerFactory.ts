import { inject, injectable } from '../di/decorators';
import { Logger } from './Logger';
import { LogSink } from './LogSink';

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
