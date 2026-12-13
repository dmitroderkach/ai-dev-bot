import type { LogSink } from './LogSink';
import type { LogFields, LogLevel } from '../types/logging';

/** How many nested `cause` levels of a logged error are kept. */
const MAX_CAUSE_DEPTH = 5;

/** One error as plain JSON (name, message, stack, the chain of causes). */
function serializeError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return error;
  const out: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
  for (const key of [
    'service',
    'operation',
    'attempts',
    'status',
    'timeoutMs',
    // A failed local command (ShellCommandError): bounded and scrubbed
    'command',
    'exitCode',
    'signal',
    'stderr',
  ] as const) {
    const value = (error as unknown as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause !== undefined && depth < MAX_CAUSE_DEPTH) out.cause = serializeError(cause, depth + 1);
  return out;
}

/**
 * Logger of one scope (a class), the same API as the userscript's (`log`, `info`, `warn`, `error`, `debug`, an
 * optional metadata argument), writing structured JSON lines: `{"time","level","scope","msg",...fields}`. An Error
 * as metadata (or under `error`) is serialized with its causes.
 */
export class Logger {
  constructor(
    private readonly sink: LogSink,
    private readonly scope: string,
    private readonly context: LogFields = {},
    private readonly now: () => Date = () => new Date()
  ) {}

  /** A logger with extra fields on every line (e.g. a correlation id per message or turn). */
  public withContext(fields: LogFields): Logger {
    return new Logger(this.sink, this.scope, { ...this.context, ...fields }, this.now);
  }

  public debug(message: string, meta?: unknown): void {
    this.write('debug', message, meta);
  }

  public info(message: string, meta?: unknown): void {
    this.write('info', message, meta);
  }

  /** Same as info (the userscript's name). */
  public log(message: string, meta?: unknown): void {
    this.write('info', message, meta);
  }

  public warn(message: string, meta?: unknown): void {
    this.write('warn', message, meta);
  }

  public error(message: string, meta?: unknown): void {
    this.write('error', message, meta);
  }

  private write(level: LogLevel, message: string, meta?: unknown): void {
    const line: Record<string, unknown> = {
      time: this.now().toISOString(),
      level,
      scope: this.scope,
      msg: message,
      ...this.context,
    };
    if (meta instanceof Error) line.error = serializeError(meta);
    else if (meta !== undefined && meta !== null && typeof meta === 'object') {
      for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
        line[key] = value instanceof Error ? serializeError(value) : value;
      }
    } else if (meta !== undefined) line.meta = meta;
    let text: string;
    try {
      text = JSON.stringify(line);
    } catch (error) {
      // A circular or BigInt field: keep the line, drop the fields
      text = JSON.stringify({ ...line, meta: undefined, unserializable: String(error) });
    }
    this.sink.write(text);
  }
}
