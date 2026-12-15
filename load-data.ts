import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { catalogAssets, decodeListing, openAsset, type Asset } from "./assets.ts";
import { parseCatalog } from "./catalog.ts";
import { bodyBytes } from "./transport.ts";

const { values } = parseArgs({ options: {
  report: { type: "string" }, dataset: { type: "string" }, concurrency: { type: "string", default: "4" },
} });
const jobs = Number(values.concurrency);
assert.ok(Number.isSafeInteger(jobs) && jobs >= 1 && jobs <= 8, "Concurrency must be between 1 and 8.");
const catalogBytes = readFileSync(new URL("./verified-catalog.json", import.meta.url));
const snapshot = createHash("sha256").update(catalogBytes).digest("hex");
const catalog = parseCatalog(JSON.parse(catalogBytes.toString("utf8")));
const assets = catalogAssets(catalog).filter(asset => !values.dataset || asset.datasets.includes(values.dataset));
assert.ok(assets.length, "No matching catalog resources.");

interface Result {
  readonly snapshot: string;
  readonly url: string;
  readonly kind: Asset["kind"];
  readonly datasets: readonly string[];
  readonly bytes?: number;
  readonly sha256?: string;
  readonly entries?: number;
  readonly error?: string;
}
function key(asset: { kind: string; url: string }): string { return asset.kind + " " + asset.url; }
const finished = new Map<string, Result>();
if (values.report) {
  try {
    for (const line of readFileSync(values.report, "utf8").trim().split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line) as Result;
      if (row.snapshot === snapshot && !row.error && row.sha256 && row.bytes) finished.set(key(row), row);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function load(asset: Asset): Promise<Pick<Result, "bytes" | "sha256" | "entries">> {
  const controller = new AbortController();
  let idle = setTimeout(() => controller.abort(new Error("No data received in 60 seconds.")), 60_000);
  try {
    const response = await openAsset(asset, controller.signal);
    const hash = createHash("sha256");
    let bytes = 0;
    let entries: number | undefined;
    if (asset.kind !== "file") {
      const body = await bodyBytes(response, 4 * 1024 * 1024, controller.signal);
      bytes = body.length;
      hash.update(body);
      const text = new TextDecoder().decode(body);
      if (asset.kind === "directory") {
        entries = decodeListing(text, asset).length;
        if (!entries) throw new Error("Directory contains no addressable members.");
      } else {
        const json: unknown = JSON.parse(text);
        if (!json || typeof json !== "object" || "error" in json) throw new Error("Invalid provider data response.");
      }
    } else {
      let started = false;
      for await (const chunk of response.body!) {
        clearTimeout(idle);
        idle = setTimeout(() => controller.abort(new Error("Data stream stalled for 60 seconds.")), 60_000);
        if (!started) {
          started = true;
          const prefix = new TextDecoder().decode(chunk.subarray(0, 512));
          if (/^\s*<(?:!doctype html|html\b)/iu.test(prefix)) throw new Error("Provider returned HTML instead of a data file.");
        }
        bytes += chunk.length;
        hash.update(chunk);
      }
      const expected = response.headers.get("content-length");
      if (!response.headers.get("content-encoding") && expected !== null && bytes !== Number(expected)) {
        throw new Error(`Truncated transfer: expected ${expected} bytes, received ${bytes}.`);
      }
    }
    if (!bytes) throw new Error("Asset is empty.");
    const sha256 = hash.digest("hex");
    if (asset.sha256 && asset.sha256.toLowerCase() !== sha256) throw new Error("Asset SHA-256 does not match the catalog.");
    return { bytes, sha256, entries };
  } finally { clearTimeout(idle); }
}

const pending = assets.filter(asset => !finished.has(key(asset)));
console.error(`Loading ${pending.length} of ${assets.length} resources for catalog ${snapshot}.`);
let checked = assets.length - pending.length;
let cursor = 0;
const failures: Result[] = [];
await Promise.all(Array.from({ length: Math.min(jobs, pending.length) }, async () => {
  while (cursor < pending.length) {
    const asset = pending[cursor++];
    const base = { snapshot, kind: asset.kind, url: asset.url, datasets: asset.datasets } as const;
    let result: Result = base;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 1500));
      try {
        result = { ...base, ...await load(asset) };
        break;
      } catch (error) {
        result = { ...base, error: String(error) };
      }
    }
    if (values.report) appendFileSync(values.report, JSON.stringify(result) + "\n");
    if (result.error) {
      failures.push(result);
      console.error(`Failed ${asset.datasets.join(", ")} | ${asset.url} | ${result.error}`);
    } else {
      finished.set(key(asset), result);
    }
    if (++checked % 10 === 0 || checked === assets.length) {
      console.error(`Loaded ${finished.size}, failed ${failures.length}, total ${assets.length}.`);
    }
  }
}));
const loaded = assets.map(asset => finished.get(key(asset))).filter(result => result !== undefined);
const bytes = loaded.reduce((total, result) => total + (result.bytes ?? 0), 0);
console.log(JSON.stringify({ snapshot, loaded: loaded.length, failed: failures.length, bytes }));
assert.equal(loaded.length, assets.length, "Some catalog resources could not be loaded completely.");
