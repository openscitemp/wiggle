import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { POWER_CLIMATOLOGY } from "../src/data/scientific-catalog.ts";
import { openPowerClimatology } from "../src/fields/power-climatology.ts";
import { FieldError } from "../src/fields/protocols.ts";

afterEach(() => vi.unstubAllGlobals());
void test("NASA climatology verifies its current publisher period before returning forcing metadata", async () => {
  let requested = 0;
  let endYear = 2025;
  vi.stubGlobal("fetch", (input: URL | string, init: RequestInit) => {
    requested++;
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "omit");
    if (String(input) === POWER_CLIMATOLOGY.catalogUrl) return Promise.resolve(Response.json({
      url: POWER_CLIMATOLOGY.serviceUrl, access: "public",
      description: `<p>Time <b>Extent:</b>&nbsp;2001/01/01 to ${endYear}/12/31 (monthly and annual averages)</p>`,
    }));
    return Promise.resolve(Response.json({ multidimensionalInfo: { variables: [{ name: "T2M", unit: "C",
      dimensions: [{ name: "month", values: Array.from({ length: 13 }, (_, index) => index + 1) }] }] } }));
  });
  const dataset = await openPowerClimatology();
  assert.equal(requested, 2);
  assert.match(dataset.metadata.name, /2001–2025/u);
  assert.equal(dataset.metadata.provenance[0].id, POWER_CLIMATOLOGY.serviceUrl);
  dataset.close();
  endYear = 2026;
  await assert.rejects(openPowerClimatology(), (error: unknown) => error instanceof FieldError && error.code === "invalid-metadata");
  assert.equal(requested, 3);
});
