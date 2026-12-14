import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";
import { parseSnowManifest } from "../src/data/manifest.ts";
import { ClimateSnowDataset } from "../src/data/snow-dataset.ts";
import { simulateSnow } from "../src/data/snow-model.ts";

const snowManifest: unknown = JSON.parse(await readFile(
  new URL("../manifests/snow.json", import.meta.url),
  "utf8",
));

void test("the snow catalogue uses all resolution published by its climate source", async () => {
  const manifest = parseSnowManifest(snowManifest);
  assert.equal(manifest.source.arcSeconds, 1_800);
  assert.match(manifest.source.serviceUrl, /^https:\/\/gis\.earthdata\.nasa\.gov\//u);
  assert.equal(manifest.modelCitationUrl, "https://doi.org/10.5194/essd-14-5573-2022");
  const dataset = await ClimateSnowDataset.load(new URL("https://example.test/snow.json"),
    () => Promise.resolve(new Response(JSON.stringify(snowManifest))));
  assert.deepEqual([dataset.width, dataset.height], [720, 360]);
});

void test("the model keeps warm climates snow-free", () => {
  assert.deepEqual(simulateSnow(Array(12).fill(10), Array(12).fill(100), 15), {
    persistent: false,
    snowDays: 0,
    snowWaterEquivalent: 0,
  });
});

void test("the model recognizes persistent cold cover without inventing snow when precipitation is absent", () => {
  assert.deepEqual(simulateSnow(Array(12).fill(-10), Array(12).fill(10), 200), {
    persistent: true,
    snowDays: 365,
    snowWaterEquivalent: 120,
  });
  assert.deepEqual(simulateSnow(Array(12).fill(-10), Array(12).fill(0), 200), {
    persistent: false,
    snowDays: 0,
    snowWaterEquivalent: 0,
  });
});

void test("the modeled seasonal snow accumulates in winter and melts in summer", () => {
  const temperature = [-8, -6, -1, 5, 10, 15, 18, 17, 11, 5, -1, -6];
  const precipitation = Array(12).fill(40);
  const winter = simulateSnow(temperature, precipitation, 15);
  const summer = simulateSnow(temperature, precipitation, 196);
  assert.ok(winter.snowWaterEquivalent >= 1);
  assert.equal(winter.persistent, false);
  assert.ok(winter.snowDays > 0 && winter.snowDays < 365);
  assert.equal(summer.snowWaterEquivalent, 0);
});
