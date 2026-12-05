import type { Logger } from '../../core/Logger';

const DEFAULT_DEADLINE_MS = 900_000;
const ERROR_MESSAGE_MAX = 1000;

/** One invocation's handler. */
export type InvocationHandler = (
  event: Record<string, unknown>,
  context: { requestId: string | null; deadline: number }
) => Promise<unknown>;

/**
 * The Lambda Runtime API loop (no runtime library): GET the next invocation, run the handler, POST its result or
 * error. `once` is for tests.
 */
export async function runtimeLoop(
  handler: InvocationHandler,
  {
    api,
    logger,
    fetchImpl = fetch,
    once = false,
  }: { api: string; logger: Logger; fetchImpl?: typeof fetch; once?: boolean }
): Promise<void> {
  const base = `http://${api}/2018-06-01/runtime/invocation`;
  do {
    const next = await fetchImpl(`${base}/next`);
    const requestId = next.headers.get('lambda-runtime-aws-request-id');
    const deadline =
      Number(next.headers.get('lambda-runtime-deadline-ms')) || Date.now() + DEFAULT_DEADLINE_MS;
    let event: Record<string, unknown> = {};
    try {
      event = (await next.json()) as Record<string, unknown>;
    } catch {
      // An empty or unreadable event: the handler gets {}
      event = {};
    }
    try {
      const result = await handler(event, { requestId, deadline });
      await fetchImpl(`${base}/${requestId}/response`, {
        method: 'POST',
        body: JSON.stringify(result ?? null),
      });
    } catch (error) {
      logger.error('invocation failed', { error });
      await fetchImpl(`${base}/${requestId}/error`, {
        method: 'POST',
        headers: { 'Lambda-Runtime-Function-Error-Type': 'Unhandled' },
        body: JSON.stringify({
          errorMessage: String((error as Error)?.message ?? error).slice(0, ERROR_MESSAGE_MAX),
          errorType: (error as Error)?.name ?? 'Error',
        }),
      });
    }
  } while (!once);
}
