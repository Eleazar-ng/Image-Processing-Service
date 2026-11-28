import { TransformBusyException } from './errors.js';

interface Waiter {
  grant: () => void;
  timer: NodeJS.Timeout;
}

/**
 * Caps how many tasks run at once. Extra callers wait in order; if no slot
 * frees up within `waitMs` they are refused with 503. Until the queue arrives
 * (Stage 7) this is what keeps CPU-heavy work from swamping the API (D-030).
 */
export class ConcurrencyLimiter {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError('The concurrency limit must be a positive integer.');
    }
  }

  get running(): number {
    return this.active;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  async run<T>(task: () => Promise<T>, waitMs: number): Promise<T> {
    await this.acquire(waitMs);
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(waitMs: number): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        grant: () => {
          clearTimeout(waiter.timer);
          resolve();
        },
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) {
            this.waiters.splice(index, 1);
          }
          reject(
            new TransformBusyException(Math.max(1, Math.ceil(waitMs / 1000))),
          );
        }, waitMs),
      };
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Hand the slot straight to the next waiter: the count stays the same.
      next.grant();
    } else {
      this.active -= 1;
    }
  }
}
