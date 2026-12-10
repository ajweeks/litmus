// Bounding how much of one kind of work runs at once, across every request in the process.

/**
 * Runs at most `max` tasks at once; the rest wait their turn in order. A task that waits longer
 * than `maxWaitMs` is dropped and `run` returns null, so a backlog can't grow without end: callers
 * treat null as "skipped because the server is busy".
 */
export class ConcurrencyLimit {
  private active = 0;
  private waiting: (() => void)[] = [];

  constructor(
    readonly max: number,
    readonly maxWaitMs: number,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T | null> {
    if (!(await this.acquire())) return null;
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  /** Tasks running now, and waiting (tests and diagnostics). */
  get stats() {
    return { active: this.active, waiting: this.waiting.length };
  }

  private acquire(): Promise<boolean> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const go = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(go);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve(false);
      }, this.maxWaitMs);
      this.waiting.push(go);
    });
  }

  /** Hand the slot straight to the next waiter, if any, so `active` never dips and lets a newcomer jump the queue. */
  private release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}
