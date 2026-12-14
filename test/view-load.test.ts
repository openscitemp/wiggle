import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { ViewLoadController } from "../src/common/view-load.ts";

afterEach(() => vi.useRealTimers());

void test("view loads cancel stale work and update only after movement settles", () => {
  vi.useFakeTimers();
  let updates = 0;
  const loads = new ViewLoadController(() => updates++, 150);
  const tile = loads.signal;
  const constraint = loads.start();

  loads.schedule();
  assert.equal(constraint.signal.aborted, true);
  assert.equal(loads.isCurrent(constraint), false);
  vi.advanceTimersByTime(100);
  loads.schedule();
  vi.advanceTimersByTime(149);
  assert.equal(updates, 0);
  vi.advanceTimersByTime(1);
  assert.equal(updates, 1);

  loads.schedule();
  loads.cancel();
  vi.runAllTimers();
  assert.equal(updates, 1);
  assert.equal(tile.aborted, true);
  assert.equal(loads.signal.aborted, false);
});
