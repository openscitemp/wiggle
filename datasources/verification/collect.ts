import assert from "node:assert/strict";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import {
    catalogDirectory,
    formatCatalog,
    parseCatalog,
    readSubjectCatalogs,
    subjectFile,
    type Entry,
} from "./catalog.ts";

const [batchPath] = process.argv.slice(2);
assert(
    batchPath && process.argv.length === 3,
    "Usage: node datasources/verification/collect.ts <candidate-batch.json>",
);
const batch = parseCatalog(await readFile(batchPath, "utf8"));
assert(
    batch.entries.length &&
        batch.entries.every((entry) => entry.kind === "dataset"),
    "Expected a nonempty batch of candidate datasets",
);

function resourceKey({ kind, url }: { kind: string; url: string }): string {
    return kind + " " + url;
}

const lock = new URL(".collection.lock", catalogDirectory);
await writeFile(lock, "", { flag: "wx" });
let added = 0;

try {
    const catalogs = new Map<string, Map<string, Entry>>();
    const locations = new Map<string, string>();

    for (const { filename, catalog } of await readSubjectCatalogs()) {
        catalogs.set(
            filename,
            new Map(catalog.entries.map((entry) => [entry.id, entry])),
        );
        for (const { id } of catalog.entries) locations.set(id, filename);
    }

    const changed = new Set<string>();

    for (const entry of batch.entries) {
        assert(entry.kind === "dataset");
        const filename = locations.get(entry.id) ?? subjectFile(entry);
        const entries = catalogs.get(filename) ?? new Map<string, Entry>();
        const existing = entries.get(entry.id);
        if (existing?.kind === "model")
            throw new Error(`Candidate ID belongs to a model: ${entry.id}`);
        const resources = [...(existing?.resources ?? [])];
        const known = new Set(resources.map(resourceKey));
        const start = resources.length;

        for (const resource of entry.resources) {
            const key = resourceKey(resource);
            if (known.has(key)) continue;
            known.add(key);
            resources.push(resource);
        }

        if (resources.length > start) {
            added += resources.length - start;
            entries.set(entry.id, { ...(existing ?? entry), resources });
            catalogs.set(filename, entries);
            changed.add(filename);
        }
    }

    for (const filename of changed) {
        const entries = catalogs.get(filename);
        assert(entries);
        const target = new URL(filename, catalogDirectory);
        const temporary = new URL(
            `.${filename}.${process.pid}.tmp`,
            catalogDirectory,
        );

        try {
            await writeFile(temporary, formatCatalog([...entries.values()]), {
                flag: "wx",
            });
            await rename(temporary, target);
        } finally {
            await rm(temporary, { force: true });
        }
    }
} finally {
    await rm(lock, { force: true });
}

console.log(`Added ${added} candidate resources to the subject catalogs.`);
