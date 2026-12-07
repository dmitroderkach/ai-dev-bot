/** One HTTP call through HttpClient. */
export interface HttpRequest {
  /** Default GET. */
  method?: string;
  url: string;
  headers?: Record<string, string>;
  /** A string, bytes or a FormData (multipart); sent as is. */
  body?: string | Uint8Array | FormData;
  /** Per-attempt timeout (default HTTP.TIMEOUT_MS). */
  timeoutMs?: number;
  /** Attempts in all (default HTTP.ATTEMPTS); 1 = no retry. */
  attempts?: number;
  /** false: a timeout ends the call at once (a slow answer would be as slow again); other failures keep retrying. */
  retryOnTimeout?: boolean;
  /**
   * Asked before each retry: false gives the call up at once (the last failure is thrown), e.g. a redraw a newer state
   * replaced or whose turn ended. Unset: every attempt goes.
   */
  stillWanted?: () => boolean;
  /** Statuses returned as a response instead of thrown (e.g. 404 of a lookup). */
  acceptStatuses?: readonly number[];
  /** Read the body as bytes (HttpResponse.bytes; body stays empty), e.g. a file download. */
  binary?: boolean;
  /** For the logs: the service and the operation (e.g. "Telegram", "sendMessage"). */
  service: string;
  operation: string;
}

/** The answer of a successful (or accepted) call; the body is read once, as text. */
export interface HttpResponse {
  status: number;
  headers: Headers;
  body: string;
  /** The body as bytes (only for a `binary` request). */
  bytes?: Uint8Array;
  /** The body parsed as JSON. */
  json<T = unknown>(): T;
}
