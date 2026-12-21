/** An object of the state bucket as text, with its ETag (for a conditional write). */
export interface StateObject {
  text: string;
  etag?: string;
}

/** Conditions of a write: ifMatch (replace exactly this version) or ifNoneMatch '*' (create only). */
export interface PutConditions {
  ifMatch?: string;
  ifNoneMatch?: string;
  contentType?: string;
}

/**
 * Options of a read. accessDeniedIsMissing: a 403 AccessDenied counts as a missing object, for a caller whose role may
 * only GetObject the key (no s3:ListBucket): S3 then answers a key that does not exist with AccessDenied, not NoSuchKey
 * (the gate's gate_common.StateStore, access_denied_is_missing).
 */
export interface ReadOptions {
  accessDeniedIsMissing?: boolean;
}

/** A read-modify-write step: the new body from the current one (null: the object does not exist); null = no write. */
export type ObjectChange = (current: string | null) => string | null | undefined;

/** A message of an SQS queue. */
export interface QueueMessage {
  body: string;
  receiptHandle: string;
  messageId?: string;
}

/** Options of a FIFO send. */
export interface QueueSendOptions {
  groupId?: string;
  deduplicationId?: string;
}

/** A CloudWatch Logs event. */
export interface LogEvent {
  timestamp: number;
  message: string;
}

/** A bounded CloudWatch Logs query (`start` and `end` inclusive, ms since the epoch). */
export interface LogFilter {
  group: string;
  start: number;
  end: number;
  pattern?: string;
  /** At most this many events … */
  limit: number;
  /** … and about this many characters (checked after each page). */
  chars: number;
  /** Ask for no further page after this moment (ms since the epoch). */
  until: number;
}

/** The answer of a log query: events oldest first, and whether the range had more. */
export interface LogFilterResult {
  events: LogEvent[];
  truncated: boolean;
}

/** An AWS Transcribe job of one audio file already in S3. */
export interface TranscribeJob {
  name: string;
  mediaUri: string;
  format: string;
  /** Transcribe language codes the speech may be in (one per language; with two or more Transcribe identifies it). */
  languages: string[];
}
