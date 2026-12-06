/** The HTTP status of an AWS SDK error ($metadata.httpStatusCode), if any. */
export function awsStatus(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
}

/** The SDK's attempt count of a failed call ($metadata.attempts), at least 1. */
export function awsAttempts(error: unknown): number {
  return (error as { $metadata?: { attempts?: number } })?.$metadata?.attempts ?? 1;
}

/** A missing object / resource (S3 NoSuchKey or a 404). */
export function isAwsMissing(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  return name === 'NoSuchKey' || name === 'NotFound' || awsStatus(error) === 404;
}

/** A request S3 refused (AccessDenied or a 403). */
export function isAwsAccessDenied(error: unknown): boolean {
  return (error as { name?: string })?.name === 'AccessDenied' || awsStatus(error) === 403;
}

/** A conditional write that lost (ETag / If-None-Match): 409 or 412. */
export function isAwsConflict(error: unknown): boolean {
  const status = awsStatus(error);
  return status === 409 || status === 412;
}

/** "<name>: <message>" of an AWS error for a log line or an error message. */
export function awsMessage(error: unknown): string {
  const named = error as { name?: string; message?: string };
  return named?.name ? `${named.name}: ${named.message ?? ''}`.trim() : String(error);
}
