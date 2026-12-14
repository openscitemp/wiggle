import assert from "node:assert/strict";
import { test } from "vitest";
import { initialPoint, readUiState, uiUrl } from "../src/ui/ui-url.ts";

void test("URL state validates coordinates, view, finite numbers and widget names", () => {
  const invalid = readUiState("?view=unknown&water=Infinity&lat=100&lon=20&projection=oops&day=-5&widgets=snow,unknown,snow");
  assert.equal(invalid.view, "flat");
  assert.equal(invalid.water, 0);
  assert.equal(invalid.point, initialPoint);
  assert.equal(invalid.projection, "equirectangular");
  assert.equal(invalid.snowDay, 1);
  assert.deepEqual(invalid.widgets, ["snow"]);
  assert.equal(readUiState("?water=&lat=&lon=").point, initialPoint);
  assert.equal(readUiState("?lon=23").point, initialPoint);
  assert.equal(readUiState("?view=section&lat=0&lon=0").point, initialPoint);
});

void test("catalog bounds apply to direct links and shorter snow archives", () => {
  const bounds = { minWaterLevel: -4000, maxWaterLevel: 4000, snowDays: 7 };
  assert.equal(readUiState("", bounds).snowDay, 7);
  const state = readUiState("?water=9000&day=99", bounds);
  assert.equal(state.water, 4000);
  assert.equal(state.snowDay, 7);
});

void test("share links round-trip settings and widget order while preserving unrelated URL data", () => {
  const state = readUiState("?view=globe&water=-123&lat=46.548&lon=7.962&projection=equal-earth&day=202&widgets=inspect,water,snow");
  const url = uiUrl(state, new URL("https://example.test/wiggle/?campaign=terrain#help"));
  assert.deepEqual(readUiState(url.search), state);
  assert.equal(url.searchParams.get("campaign"), "terrain");
  assert.equal(url.hash, "#help");
  assert.equal(uiUrl(readUiState(""), new URL("https://example.test/wiggle/?view=globe&day=202")).search, "");
});
