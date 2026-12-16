import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseVerifiedCatalog } from "../../src/data/catalog/index.ts";
import { readSubjectCatalogs, sourceCatalogDigest } from "./catalog.ts";

const [, , path, ...extra] = process.argv;
assert(
    path && !extra.length,
    "Usage: node datasources/verification/check-catalog.ts <catalog.json>",
);

const { summary } = parseVerifiedCatalog(
    JSON.parse(await readFile(path, "utf8")),
);

const parts = await readSubjectCatalogs();
const digest = sourceCatalogDigest(parts);
assert(
    summary.sourceSha256 === digest,
    `Verified catalog does not match the source catalog digest ${digest}`,
);
console.log(
    `Verified catalog matches ${parts.length} subject catalogs (${digest}).`,
);
