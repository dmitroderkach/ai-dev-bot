import { injectable } from '../di/decorators.js';

/** Time for the code that waits or stamps: one place, so tests use fake timers or a stub. */
@injectable()
export class Clock {
  /** Milliseconds since the epoch. */
  public now(): number {
    return Date.now();
  }

  /** The current time as a Date. */
  public date(): Date {
    return new Date(this.now());
  }

  /** Resolves after `ms` milliseconds. */
  public sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
