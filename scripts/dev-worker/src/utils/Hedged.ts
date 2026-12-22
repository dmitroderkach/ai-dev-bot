/** The calls that take over when the first one does not answer. */
export interface Backups<T> {
  /** How long the first call has the field to itself. */
  afterMs: number;
  /** The first call is still running after that: started next to it, the first answer of them all wins. */
  slow: () => Promise<T>[];
  /** The first call failed before that. */
  failed: () => Promise<T>;
}

/**
 * The answer of `first`, or of its backups when it is slow or fails: a call that hangs costs the wait of `afterMs`, not
 * its whole timeout. A call that lost runs to its own end unheard. Throws only when every call failed (the error of
 * the last backup).
 */
export async function hedged<T>(first: () => Promise<T>, backups: Backups<T>): Promise<T> {
  const call = first();
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    call.then(
      (value) => ({ kind: 'answered' as const, value }),
      () => ({ kind: 'failed' as const })
    ),
    new Promise<{ kind: 'slow' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'slow' }), backups.afterMs);
    }),
  ]);
  clearTimeout(timer);
  if (outcome.kind === 'answered') return outcome.value;
  if (outcome.kind === 'failed') return backups.failed();
  try {
    return await Promise.any([call, ...backups.slow()]);
  } catch (error) {
    throw (error as AggregateError).errors.at(-1);
  }
}
