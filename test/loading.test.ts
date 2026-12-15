import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { observeDisplayWork, type LoadingStatus } from "../src/ui/loading-state.ts";

afterEach(() => vi.useRealTimers());

void test("brief display work stays quiet and pending display work shows only measured progress", () => {
  vi.useFakeTimers();
  let state: LoadingStatus = { visible: false };
  const receive = observeDisplayWork(status => { state = status; });
  receive({ id: 1, type: "begin" });
  receive({ id: 1, type: "finish" });
  vi.advanceTimersByTime(500);
  assert.equal(state.visible, false);

  receive({ id: 2, type: "begin" });
  vi.advanceTimersByTime(200);
  assert.deepEqual(state, { visible: true, percentage: undefined });
  receive({ id: 2, type: "progress", percentage: 50 });
  assert.equal(state.percentage, 50);
  receive({ id: 2, type: "progress", percentage: 100 });
  assert.equal(state.percentage, 50);
  receive({ id: 2, type: "finish" });
  vi.advanceTimersByTime(100);
  receive({ id: 3, type: "begin" });
  assert.deepEqual(state, { visible: true, percentage: undefined });
  receive({ id: 3, type: "coverage", ready: 0, total: 4 });
  assert.equal(state.percentage, 0);
  receive({ id: 3, type: "coverage", ready: 3, total: 4 });
  assert.equal(state.percentage, 75);
  receive({ id: 3, type: "finish" });
  vi.advanceTimersByTime(500);
  assert.equal(state.visible, false);
});
