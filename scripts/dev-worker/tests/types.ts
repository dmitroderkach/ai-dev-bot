import type { ChildProcess } from 'node:child_process';

/** One line of $INTEGRATION_ROOT/events.jsonl. */
export interface IntegrationEvent {
  at: number;
  pid: number;
  kind: string;
  [field: string]: unknown;
}

/** A Bot API call as recorded. */
export interface TelegramCall {
  method: string;
  body: Record<string, unknown>;
}

export interface WaitOptions {
  timeoutMs?: number;
  /** Fail early when this process exits while waiting. */
  process?: ChildProcess;
}

/** What a scenario leaves out of its record (timing-dependent entries). */
export interface RecordOptions {
  dropTelegram?: RegExp[];
  dropS3?: RegExp[];
  /**
   * Placeholders of the scenario's own (global patterns on the normalized record's JSON), for what differs from run to
   * run only in its texts (e.g. a date in the owner's locale): `normalize` stays the same for every fixture.
   */
  replace?: [RegExp, string][];
  /**
   * Two Bot API calls the lane sends side by side (neither waits for the other): next to each other they are recorded in
   * this order, whichever came first. Both must still be there, and nothing may come between them.
   */
  sideBySide?: [first: RegExp, second: RegExp][];
}

/** The normalized record of a run: the content of a fixture. */
export interface IntegrationRecord {
  telegram: Record<string, unknown>[];
  claude: Record<string, unknown>[];
  lambda: Record<string, unknown>[];
  other: Record<string, unknown>[];
  s3: Record<string, unknown>;
  /** "put <key>" / "delete <key>" of every object written or deleted during the run, sorted. */
  s3Written: string[];
}
