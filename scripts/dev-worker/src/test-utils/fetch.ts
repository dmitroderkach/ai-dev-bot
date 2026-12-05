import { vi } from 'vitest';

/** A scripted answer of the stubbed fetch: a response, or an error thrown by fetch itself. */
export type FetchStep =
  { status: number; body?: string; headers?: Record<string, string> } | { throws: Error };

/** Stub the global fetch with scripted answers, in order; returns the spy (calls recorded). */
export function stubFetch(steps: FetchStep[]) {
  const queue = [...steps];
  const spy = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const step = queue.shift();
    if (!step) throw new Error('fetch called more often than scripted');
    if ('throws' in step) throw step.throws;
    return new Response(step.body ?? '', { status: step.status, headers: step.headers });
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

/** An error like the one AbortSignal.timeout makes fetch throw. */
export function timeoutError(): Error {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  return error;
}
