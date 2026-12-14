import assert from "node:assert/strict";
import { test } from "vitest";
import { activeWaterLevel, initialPoint, readUiState, uiUrl } from "../src/ui/ui-url.ts";

void test("URL state validates coordinates, view, finite numbers and widget names", () => {
  const invalid = readUiState("?view=unknown&water=Infinity&lat=100&lon=20&projection=oops&widgets=field,unknown,field");
  assert.equal(invalid.view, "flat");
  assert.equal(invalid.water, 0);
  assert.equal(invalid.point, initialPoint);
  assert.equal(invalid.projection, "equirectangular");
  assert.deepEqual(invalid.widgets, ["field"]);
  assert.equal(readUiState("?water=&lat=&lon=").point, initialPoint);
  assert.equal(readUiState("?lon=23").point, initialPoint);
  assert.equal(readUiState("?view=section&lat=0&lon=0").point, initialPoint);
});

void test("catalog bounds apply to direct links", () => {
  const bounds = { minWaterLevel: -4000, maxWaterLevel: 4000 };
  const state = readUiState("?water=9000", bounds);
  assert.equal(state.water, 4000);
});

void test("sea level is inactive until the water tool is enabled", () => {
  assert.equal(activeWaterLevel(readUiState("?water=25")), undefined);
  assert.equal(activeWaterLevel(readUiState("?water=25&widgets=water")), 25);
});

void test("share links round-trip settings and widget order while preserving unrelated URL data", () => {
  const state = readUiState("?view=globe&water=-123&lat=46.548&lon=7.962&projection=equal-earth&widgets=inspect,water,field");
  const url = uiUrl(state, new URL("https://example.test/wiggle/?campaign=terrain#help"));
  assert.deepEqual(readUiState(url.search), state);
  assert.equal(url.searchParams.get("campaign"), "terrain");
  assert.equal(url.hash, "#help");
  assert.equal(uiUrl(readUiState(""), new URL("https://example.test/wiggle/?view=globe")).search, "");
});
