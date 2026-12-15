import assert from "node:assert/strict";
import { test } from "vitest";
import { TaskPool } from "../src/common/task-pool.ts";

void test("data work has a concurrency bound and cancelled queued reads perform no I/O", async () => {
  const pool = new TaskPool(2);
  const first = Promise.withResolvers<void>();
  let running = 0;
  let maximum = 0;
  let starts = 0;
  const work = async (): Promise<number> => {
    starts++;
    maximum = Math.max(maximum, ++running);
    await first.promise;
    running--;
    return starts;
  };
  const reads = [pool.run(work), pool.run(work)];
  const abort = new AbortController();
  const cancelled = pool.run(work, abort.signal);
  abort.abort(new Error("superseded view"));
  await assert.rejects(cancelled, /superseded view/u);
  const last = pool.run(work);
  first.resolve();
  await Promise.all([...reads, last]);
  assert.equal(starts, 3);
  assert.equal(maximum, 2);
});
