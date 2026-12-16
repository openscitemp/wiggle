import type { DownloadExtension } from "../../common/download-format.ts";

const json = async () => (await import("./json.ts")).decode;
const jsonl = async () => (await import("./json.ts")).decodeLines;
const netcdf = async () => (await import("./netcdf.ts")).decode;
const tiff = async () => (await import("./geotiff.ts")).decode;
const shp = async () => (await import("./shapefile.ts")).decode;
const csv = async () => (await import("./delimited.ts")).decodeCsv;
const tsv = async () => (await import("./delimited.ts")).decodeTsv;
export const downloadDecoders = {
    ".geojson": json,
    ".ndjson": jsonl,
    ".jsonl": jsonl,
    ".json": json,
    ".netcdf": netcdf,
    ".nc4": netcdf,
    ".nc": netcdf,
    ".zarr": async () => (await import("./zarr.ts")).decode,
    ".tiff": tiff,
    ".tif": tiff,
    ".shp": shp,
    ".csv": csv,
    ".tsv": tsv,
} as const satisfies Record<DownloadExtension, () => Promise<unknown>>;
