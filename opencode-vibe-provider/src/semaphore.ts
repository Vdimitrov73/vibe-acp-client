/**
 * Bounded concurrency gate for vibe-acp calls. One slot is held per model
 * call (one `vibe-acp` subprocess each); `acquire()` resolves with an
 * idempotent release closure so callers can release from a `finally`. An
 * aborted caller leaves the queue at once instead of waiting for a slot.
 */

export type Release = () => void;

export interface Semaphore {
  acquire(signal?: AbortSignal): Promise<Release>;
}

const DEFAULT_LIMIT = 2;

export function createSemaphore(limit: number): Semaphore {
  const capacity =
    Number.isInteger(limit) && limit >= 1 ? limit : DEFAULT_LIMIT;
  let active = 0;
  const waiters: Array<() => void> = [];

  const grant = (resolve: (release: Release) => void): void => {
    active += 1;
    let released = false;
    resolve(() => {
      if (released) return;
      released = true;
      active -= 1;
      waiters.shift()?.();
    });
  };

  return {
    acquire(signal?: AbortSignal): Promise<Release> {
      return new Promise<Release>((resolve, reject) => {
        const fail = (): void => {
          const reason: unknown = signal?.reason;
          reject(reason instanceof Error ? reason : new Error("aborted"));
        };
        if (signal?.aborted === true) {
          fail();
          return;
        }
        if (active < capacity && waiters.length === 0) {
          grant(resolve);
          return;
        }
        const waiter = (): void => {
          signal?.removeEventListener("abort", leave);
          grant(resolve);
        };
        const leave = (): void => {
          const index = waiters.indexOf(waiter);
          if (index === -1) return;
          waiters.splice(index, 1);
          fail();
        };
        waiters.push(waiter);
        signal?.addEventListener("abort", leave, { once: true });
      });
    },
  };
}
