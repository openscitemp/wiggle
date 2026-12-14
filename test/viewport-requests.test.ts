import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { ViewportRequests } from "../src/common/viewport-requests.ts";

afterEach(() => vi.useRealTimers());

void test("viewport movement cancels stale constraints and settles once", () => {
  vi.useFakeTimers();
  const requests = new ViewportRequests(150);
  const firstConstraint = requests.begin();
  let runs = 0;
  requests.settled(() => runs++);
  requests.moving();
  assert.equal(firstConstraint.signal.aborted, true);
  vi.advanceTimersByTime(200);
  assert.equal(runs, 0);
  requests.settled(() => runs++);
  requests.settled(() => runs++);
  vi.advanceTimersByTime(150);
  assert.equal(runs, 1);
  const latest = requests.begin();
  assert.equal(requests.isCurrent(latest), true);
  requests.begin();
  assert.equal(requests.isCurrent(latest), false);
});
