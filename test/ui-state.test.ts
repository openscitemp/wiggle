import assert from "node:assert/strict";
import { test } from "vitest";
import { changeView, connectHistory, createUiStore, selectPoint, toggleWidget } from "../src/ui/state.ts";
import { initialPoint, landmarks, widgetAvailable } from "../src/ui/ui-url.ts";

void test("view and selection actions keep the Atlantic transect valid and retain widget order", () => {
  const store = createUiStore();
  selectPoint(store, landmarks[5]!);
  changeView(store, "section");
  assert.equal(store.getState().point, initialPoint);
  selectPoint(store, landmarks[5]!);
  assert.equal(store.getState().view, "flat");
  const previous = store.getState().point;
  selectPoint(store, { longitude: Number.NaN, latitude: 0 });
  assert.equal(store.getState().point, previous);
  toggleWidget(store, "inspect", true);
  toggleWidget(store, "water", true);
  toggleWidget(store, "inspect", false);
  toggleWidget(store, "inspect", true);
  toggleWidget(store, "water", true);
  assert.deepEqual(store.getState().widgets, ["water", "inspect"]);
  assert.equal(widgetAvailable("projection", "globe"), false);
  assert.equal(widgetAvailable("navigation", "section"), false);
  assert.equal(widgetAvailable("water", "section"), true);
});

void test("history pushes discrete changes, replaces slider changes and restores popstate without writing", () => {
  const store = createUiStore();
  let current = new URL("https://example.test/wiggle/");
  const calls: string[] = [];
  const events = new EventTarget();
  const browser = {
    location: { get href() { return current.href; }, get search() { return current.search; } },
    history: {
      pushState: (_data: unknown, _title: string, url: string | URL | null | undefined) => { current = new URL(String(url)); calls.push("push"); },
      replaceState: (_data: unknown, _title: string, url: string | URL | null | undefined) => { current = new URL(String(url)); calls.push("replace"); },
    },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  } as unknown as Pick<Window, "location" | "history" | "addEventListener" | "removeEventListener">;
  const disconnect = connectHistory(store, browser, { minWaterLevel: -4000, maxWaterLevel: 4000, snowDays: 365 });
  changeView(store, "globe");
  store.setState({ water: 25 });
  assert.deepEqual(calls, ["push", "replace"]);
  current = new URL("https://example.test/wiggle/?view=section&water=-5000&day=900&widgets=water,inspect");
  events.dispatchEvent(new Event("popstate"));
  assert.equal(store.getState().view, "section");
  assert.equal(store.getState().water, -4000);
  assert.equal(store.getState().snowDay, 365);
  assert.deepEqual(store.getState().widgets, ["water", "inspect"]);
  assert.deepEqual(calls, ["push", "replace"]);
  disconnect();
  changeView(store, "flat");
  assert.deepEqual(calls, ["push", "replace"]);
});
