import assert from "node:assert/strict";
import { test } from "node:test";
import { verifiedEntries, type CandidateEntry } from "./verify-catalog.ts";

void test("the verified catalog retains available alternatives and drops incomplete service profiles", () => {
  const entries: CandidateEntry[] = [
    { id: "data", kind: "dataset", resources: [
      { kind: "file", url: "https://example.test/offline.nc" },
      { kind: "file", url: "https://example.test/public.nc" },
    ] },
    { id: "forcing", kind: "dataset", resources: [{
      kind: "service", url: "https://example.test/service", probes: [
        { kind: "json", url: "https://example.test/meta" }, { kind: "tiff", url: "https://example.test/tiff" },
      ],
    }] },
    { id: "model", kind: "model", profiles: [{ bindings: { temperature: { dataset: "forcing" } } }] },
  ];
  assert.deepEqual(verifiedEntries(entries, new Set(["file https://example.test/public.nc", "json https://example.test/meta"])), [
    { id: "data", kind: "dataset", resources: [{ kind: "file", url: "https://example.test/public.nc" }] },
    { id: "model", kind: "model", profiles: [] },
  ]);
});
