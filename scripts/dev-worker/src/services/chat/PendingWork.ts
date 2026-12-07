import { injectable } from '../../di/decorators';

/**
 * Work that still leads to something in the chat after a turn ended (the voice reply: synthesis and sendVoice): the
 * lane does not count as idle while any of it runs, and waits for it (up to a limit) before it stops, so the sandbox
 * is not frozen half-way and the voice does not arrive only with the owner's next message.
 */
@injectable()
export class PendingWork {
  private readonly pending = new Set<Promise<unknown>>();

  /** Run `work` as pending work; its errors are the caller's to handle. */
  public track<T>(work: () => Promise<T>): Promise<T> {
    const promise: Promise<T> = Promise.resolve()
      .then(work)
      .finally(() => this.pending.delete(promise));
    this.pending.add(promise);
    return promise;
  }

  public busy(): boolean {
    return this.pending.size > 0;
  }

  /** Wait until everything pending settled or `ms` passed; true when nothing is left. */
  public async settle(ms: number): Promise<boolean> {
    if (!this.pending.size) return true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.pending]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, ms));
      }),
    ]);
    clearTimeout(timer);
    return this.pending.size === 0;
  }
}
