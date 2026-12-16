import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
    parseCatalog,
    readSubjectCatalogs,
    sourceCatalogDigest,
} from "./catalog.ts";

const [, , path, ...extra] = process.argv;
assert(
    path && !extra.length,
    "Usage: node datasources/verification/check-catalog.ts <catalog.json>",
);

const parts = await readSubjectCatalogs();
const catalog = parseCatalog(await readFile(path, "utf8"));
const digest = sourceCatalogDigest(parts);
assert(
    catalog.entries.some((entry) => entry.kind === "dataset"),
    "Verified catalog contains no datasets",
);
assert(
    "sourceSha256" in catalog && catalog.sourceSha256 === digest,
    `Verified catalog does not match the source catalog digest ${digest}`,
);
console.log(
    `Verified catalog matches ${parts.length} subject catalogs (${digest}).`,
);
