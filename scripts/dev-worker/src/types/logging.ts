/** Log levels of the JSON lines. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Extra fields of a log line (correlation id, service, operation…). */
export type LogFields = Record<string, unknown>;
