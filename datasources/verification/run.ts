import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { parseVerifiedCatalog } from "../../src/data/catalog/index.ts";
import {
    decoderEligibleEntries,
    planVerification,
    probeKey,
    readSubjectCatalogs,
    sourceCatalogDigest,
    verifiedEntries,
} from "./catalog.ts";
import { openChromium } from "./chromium.ts";
import { probeCurl } from "./curl.ts";
import { verify } from "./verify.ts";

const root = new URL("../../", import.meta.url);
const started = performance.now();

try {
    console.log("Reading subject catalogs from datasources/.");
    const parts = await readSubjectCatalogs();
    const sourceSha256 = sourceCatalogDigest(parts);
    const catalog = {
        version: 2 as const,
        sourceSha256,
        entries: decoderEligibleEntries(
            parts.flatMap((part) => part.catalog.entries),
        ),
    };

    const { checks, groups, directCheckCount } = planVerification(catalog);
    const candidateDatasets = catalog.entries.filter(
        (entry) => entry.kind === "dataset",
    ).length;

    console.log(
        `Loaded ${parts.length} subject catalogs (${sourceSha256}). Checking ${checks.length} unique endpoints across ${candidateDatasets} candidate datasets.`,
    );
    console.log(
        `Verification plan: ${groups.size} delivery groups using canonical probes, ${directCheckCount} unique probes for ungrouped resources.`,
    );

    const result = await verify(checks, probeCurl, openChromium, {
        progress: console.log,
    });

    let admittedGroups = 0;
    let admittedGroupResources = 0;

    for (const [name, { probe, members }] of groups) {
        const admitted = result.successes.has(probeKey(probe));
        console.log(
            `Delivery group ${JSON.stringify({ name, probe, members, admitted })}`,
        );

        if (admitted) {
            admittedGroups++;
            admittedGroupResources += members;
        }
    }

    console.log(
        `Admitted ${admittedGroups}/${groups.size} delivery groups covering ${admittedGroupResources} resources by canonical probe.`,
    );
    const entries = verifiedEntries(catalog, result.successes, groups);
    const datasetCount = entries.filter(
        (entry) => entry.kind === "dataset",
    ).length;

    console.log(
        `Admitted ${datasetCount}/${candidateDatasets} datasets after ${result.totalSeconds.toFixed(1)} s of verification. ${result.failures.length} endpoints failed.`,
    );
    const output = { ...catalog, entries };
    parseVerifiedCatalog(output);

    const dist = new URL("dist/", root);
    await mkdir(dist, { recursive: true });
    const temporary = new URL(`catalog.${process.pid}.tmp`, dist);

    try {
        await writeFile(temporary, JSON.stringify(output, null, 2) + "\n");
        await rename(temporary, new URL("catalog.json", dist));
    } finally {
        await rm(temporary, { force: true });
    }

    console.log(
        `Wrote dist/catalog.json in ${((performance.now() - started) / 1000).toFixed(1)} s total.`,
    );
} catch (error) {
    console.error(
        `Verification failed after ${((performance.now() - started) / 1000).toFixed(1)} s.`,
        error,
    );
    process.exitCode = 1;
}
