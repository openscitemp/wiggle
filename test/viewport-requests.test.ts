import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { ViewportRequests } from "../src/common/viewport-requests.ts";

afterEach(() => vi.useRealTimers());

void test("viewport movement cancels detail and constraint work and settles once", () => {
  vi.useFakeTimers();
  const requests = new ViewportRequests(150);
  const firstDetail = requests.detailSignal;
  const firstConstraint = requests.begin();
  let runs = 0;
  requests.settled(() => runs++);
  requests.moving();
  assert.equal(firstDetail.aborted, true);
  assert.equal(firstConstraint.signal.aborted, true);
  assert.notEqual(requests.detailSignal, firstDetail);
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
