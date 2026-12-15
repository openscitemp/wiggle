import assert from "node:assert/strict";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { parseCatalog, type Dataset, type Model, type Resource } from "./catalog.ts";

type Inventory = { version: 2; entries: (Dataset | Model)[] };

const batchPath = process.argv[2];
assert.ok(batchPath && process.argv.length === 3, "Usage: node collect-candidates.ts <candidate-batch.json>");
const batch = JSON.parse(await readFile(batchPath, "utf8")) as Inventory;
const candidates = parseCatalog(batch);
assert.ok(candidates.size, "The candidate batch is empty.");

const inventoryPath = new URL("./source-catalog.json", import.meta.url);
const temporary = new URL("./source-catalog.collecting.tmp", import.meta.url);
const pending = await open(temporary, "wx");
let added = 0;

function identity(resource: Resource): string {
  return resource.kind + " " + resource.url;
}

try {
  const before = await readFile(inventoryPath, "utf8");
  const inventory = JSON.parse(before) as Inventory;
  parseCatalog(inventory);
  const entries = new Map(inventory.entries.map(entry => [entry.id, entry]));

  for (const candidate of batch.entries) {
    assert.ok(candidate.kind === "dataset", "The collector accepts dataset candidates.");
    const previous = entries.get(candidate.id);
    assert.ok(previous === undefined || previous.kind === "dataset", "Candidate ID belongs to a model: " + candidate.id);
    const resources = [...(previous?.resources ?? [])];
    const known = new Set(resources.map(identity));
    for (const resource of candidate.resources) {
      const key = identity(resource);
      if (known.has(key)) continue;
      known.add(key);
      resources.push(resource);
      added++;
    }
    if (resources.length > (previous?.resources.length ?? 0)) {
      entries.set(candidate.id, { ...(previous ?? candidate), resources });
    }
  }

  if (added) {
    const header = JSON.stringify({ ...inventory, entries: undefined }).slice(0, -1);
    const rows = [...entries.values()].map(entry => JSON.stringify(entry));
    await pending.writeFile(header + ',"entries":[\n' + rows.join(",\n") + "\n]}\n");
  }
  await pending.close();
  if (added) {
    assert.equal(await readFile(inventoryPath, "utf8"), before, "The source catalog changed during collection. Retry the batch.");
    await rename(temporary, inventoryPath);
  } else {
    await unlink(temporary);
  }
} catch (error) {
  await pending.close();
  await unlink(temporary);
  throw error;
}

console.log(`Added ${added} candidate resources to source-catalog.json.`);
