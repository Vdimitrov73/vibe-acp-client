import { describe, expect, it } from "vitest";
import { createSemaphore, type Release } from "../../src/semaphore.js";

describe("createSemaphore", () => {
  it("drops an aborted waiter at once and keeps the order of the others (F1)", async () => {
    const semaphore = createSemaphore(1);
    const release = await semaphore.acquire();
    const order: string[] = [];
    const queue = (name: string, signal?: AbortSignal): Promise<Release> =>
      semaphore.acquire(signal).then((slot) => {
        order.push(name);
        return slot;
      });
    const abort = new AbortController();
    const first = queue("first");
    const gone = queue("gone", abort.signal);
    const last = queue("last");

    abort.abort(new Error("user stopped"));
    await expect(gone).rejects.toThrow("user stopped");
    expect(order).toEqual([]);

    release();
    (await first)();
    (await last)();
    expect(order).toEqual(["first", "last"]);
  });

  it("rejects an already aborted caller without taking the free slot", async () => {
    const semaphore = createSemaphore(1);
    await expect(semaphore.acquire(AbortSignal.abort())).rejects.toThrow(/abort/i);
    (await semaphore.acquire())();
  });

  it("ignores an abort that arrives after the slot was granted", async () => {
    const semaphore = createSemaphore(1);
    const abort = new AbortController();
    const release = await semaphore.acquire();
    const queued = semaphore.acquire(abort.signal);
    release();
    const second = await queued;
    abort.abort();
    let third = false;
    const waiting = semaphore.acquire().then((slot) => {
      third = true;
      return slot;
    });
    await Promise.resolve();
    expect(third).toBe(false);
    second();
    second();
    (await waiting)();
  });
});
