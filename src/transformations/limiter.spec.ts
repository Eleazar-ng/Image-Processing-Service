import { vi } from 'vitest';
import { TransformBusyException } from './errors.js';
import { ConcurrencyLimiter } from './limiter.js';

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('ConcurrencyLimiter', () => {
  it('rejects a limit that is not a positive integer', () => {
    expect(() => new ConcurrencyLimiter(0)).toThrow(RangeError);
    expect(() => new ConcurrencyLimiter(1.5)).toThrow(RangeError);
  });

  it('runs up to the limit at once and makes the rest wait', async () => {
    const limiter = new ConcurrencyLimiter(2);
    const gates = [deferred(), deferred(), deferred()];
    const started: number[] = [];

    const runs = gates.map((gate, index) =>
      limiter.run(async () => {
        started.push(index);
        await gate.promise;
        return index;
      }, 1000),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual([0, 1]);
    expect(limiter.running).toBe(2);
    expect(limiter.waiting).toBe(1);

    gates[0]?.resolve();
    await runs[0];
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);

    gates[1]?.resolve();
    gates[2]?.resolve();
    expect(await Promise.all(runs)).toEqual([0, 1, 2]);
    expect(limiter.running).toBe(0);
  });

  it('serves waiters in the order they arrived', async () => {
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred();
    const order: string[] = [];

    const first = limiter.run(() => gate.promise, 1000);
    const second = limiter.run(
      () => Promise.resolve(order.push('second')),
      1000,
    );
    const third = limiter.run(() => Promise.resolve(order.push('third')), 1000);

    gate.resolve();
    await Promise.all([first, second, third]);

    expect(order).toEqual(['second', 'third']);
  });

  it('refuses a caller that waits too long', async () => {
    vi.useFakeTimers();
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred();
    const busy = limiter.run(() => gate.promise, 5000);

    const refused = limiter.run(() => Promise.resolve('never'), 2500);
    const assertion = expect(refused).rejects.toBeInstanceOf(
      TransformBusyException,
    );
    await vi.advanceTimersByTimeAsync(2500);
    await assertion;

    gate.resolve();
    await busy;
  });

  it('rounds the retry hint up to whole seconds, at least 1', async () => {
    vi.useFakeTimers();
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred();
    const busy = limiter.run(() => gate.promise, 60_000);

    const refused = limiter.run(() => Promise.resolve(), 2500);
    const caught = refused.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2500);

    expect(((await caught) as TransformBusyException).retryAfterSeconds).toBe(
      3,
    );
    gate.resolve();
    await busy;
  });

  it('does not run a task whose caller gave up, and does not leak its slot', async () => {
    vi.useFakeTimers();
    const limiter = new ConcurrencyLimiter(1);
    const gate = deferred();
    const task = vi.fn(() => Promise.resolve());
    const busy = limiter.run(() => gate.promise, 60_000);

    const refused = limiter.run(task, 100).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    gate.resolve();
    await busy;

    expect(task).not.toHaveBeenCalled();
    expect(limiter.waiting).toBe(0);
    expect(limiter.running).toBe(0);
    await expect(limiter.run(() => Promise.resolve('ok'), 100)).resolves.toBe(
      'ok',
    );
  });

  it('frees the slot when a task throws', async () => {
    const limiter = new ConcurrencyLimiter(1);

    await expect(
      limiter.run(() => Promise.reject(new Error('boom')), 100),
    ).rejects.toThrow('boom');

    expect(limiter.running).toBe(0);
    await expect(limiter.run(() => Promise.resolve('next'), 100)).resolves.toBe(
      'next',
    );
  });
});
