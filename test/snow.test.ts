import assert from "node:assert/strict";
import { test } from "vitest";
import { loadSnowDataset } from "../src/data/snow-dataset.ts";
import { snowReading } from "../src/domain/snow.ts";
import { snowCatalog, snowFixture, snowJanuaryAsset, snowJulyAsset, snowManifest } from "./snow-fixture.ts";

void test("daily observations keep dates, north-to-south rows and missing classes distinct", async () => {
  const winter = await snowFixture(Uint8Array.of(0, 1, 2, 100, 3, 1, 1, 110));
  const summer = await snowFixture(Uint8Array.of(0, 1, 1, 100, 3, 1, 2, 110));
  let januaryRequests = 0;
  let julyRequests = 0;
  const dataset = await loadSnowDataset(new URL("https://example.test/manifests/snow.json"), input => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === "/manifests/snow.json") return Promise.resolve(Response.json(snowManifest));
    if (path === "/snow/") return Promise.resolve(new Response(snowCatalog));
    if (path.endsWith(snowJanuaryAsset)) {
      januaryRequests++;
      return Promise.resolve(new Response(new Uint8Array(winter)));
    }
    if (path.endsWith(snowJulyAsset)) {
      julyRequests++;
      return Promise.resolve(julyRequests === 1 ? new Response(null, { status: 503 })
        : new Response(new Uint8Array(summer)));
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const north = { longitude: 45, latitude: 45 };
  const south = { longitude: 45, latitude: -45 };
  const januaryTime = dataset.times[14];
  const julyTime = dataset.times[201];
  const missingTime = dataset.times[277];
  assert.equal(januaryTime, "2025-01-15");
  assert.equal(julyTime, "2025-07-21");
  assert.ok(missingTime);

  const january = await dataset.overview(januaryTime);
  assert.equal(january?.values[2], 1);
  assert.equal(january?.values[6], 0);
  assert.deepEqual(await dataset.at(januaryTime, north), { status: "available", value: 1 });
  assert.deepEqual(await dataset.at(januaryTime, south), { status: "available", value: 0 });
  assert.equal(januaryRequests, 1);
  assert.deepEqual(await dataset.at(januaryTime, { longitude: 180, latitude: -90 }), { status: "outside" });
  assert.equal(snowReading(await dataset.at(januaryTime, { longitude: 135, latitude: 45 })),
    "Land cover undetermined");

  await assert.rejects(dataset.overview(julyTime), /HTTP 503/u);
  assert.equal(await dataset.overview(missingTime), null);
  const july = await dataset.overview(julyTime);
  assert.equal(july?.values[2], 0);
  assert.equal(july?.values[6], 1);
  assert.deepEqual(await dataset.at(julyTime, north), { status: "available", value: 0 });
  assert.deepEqual(await dataset.at(julyTime, south), { status: "available", value: 1 });
  assert.equal(julyRequests, 2);
});
