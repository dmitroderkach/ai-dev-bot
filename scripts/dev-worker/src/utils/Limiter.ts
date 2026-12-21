/** At most `max` tasks at once; the rest wait in order (a task given `first` waits in front of the others). */
export class Limiter {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly max: number) {}

  /** Run `task` once there is room for it. */
  public async run<T>(task: () => Promise<T>, { first = false } = {}): Promise<T> {
    // A task that ends hands its place to the next waiting one, so nothing slips in between
    if (this.running >= this.max)
      await new Promise<void>((resolve) => {
        if (first) this.waiting.unshift(resolve);
        else this.waiting.push(resolve);
      });
    else this.running++;
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}
