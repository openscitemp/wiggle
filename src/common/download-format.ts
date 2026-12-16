import type { Probe, Resource } from "../data/catalog/index.ts";

const downloadExtensions = [
    ".geojson",
    ".ndjson",
    ".jsonl",
    ".json",
    ".netcdf",
    ".nc4",
    ".nc",
    ".zarr",
    ".tiff",
    ".tif",
    ".shp",
    ".csv",
    ".tsv",
] as const;

export type DownloadExtension = (typeof downloadExtensions)[number];

const compressionExtensions = [".gz", ".zip"] as const;
export type CompressionExtension = (typeof compressionExtensions)[number];

function compressionExtension(
    pathname: string,
): CompressionExtension | undefined {
    return compressionExtensions.find((extension) =>
        pathname.endsWith(extension),
    );
}

export function downloadCompression(
    url: URL,
): CompressionExtension | undefined {
    return (
        compressionExtension(url.pathname.toLowerCase()) ??
        (url.searchParams.get("outputFormat")?.toLowerCase() === "shape-zip"
            ? ".zip"
            : undefined)
    );
}

type Download = Readonly<{
    kind: Resource["kind"] | Probe["kind"];
    url: string;
}>;

export function zarrRoot(
    resource: Pick<Resource, "kind" | "url">,
    download: Download,
): URL | undefined {
    if (resource.kind !== "service" || download.kind !== "file") return;
    const root = new URL(resource.url);
    if (root.search || root.hash || !/\.zarr\/?$/iu.test(root.pathname)) return;
    if (!root.pathname.endsWith("/")) root.pathname += "/";

    return new URL(download.url).href === new URL(".zmetadata", root).href
        ? root
        : undefined;
}

const formatHints = {
    json: ".json",
    geojson: ".geojson",
    coveragejson: ".json",
    jsonl: ".jsonl",
    csv: ".csv",
    tsv: ".tsv",
} as const;

function formatHint(
    download: Download,
    formats: readonly string[],
): DownloadExtension | undefined {
    if (download.kind === "tiff") return ".tiff";
    if (download.kind === "json") return ".json";
    const output = new URL(download.url).searchParams
        .get("outputFormat")
        ?.toLowerCase();

    if (output === "shape-zip" && formats.includes("shapefile")) return ".shp";

    return Object.entries(formatHints).find(([name]) =>
        formats.includes(name),
    )?.[1];
}

function namedExtension(
    pathname: string,
    formats: readonly string[],
): DownloadExtension | undefined {
    const compression = compressionExtension(pathname);
    const base = compression
        ? pathname.slice(0, -compression.length)
        : pathname;

    if (compression === ".zip")
        return base.endsWith(".shp") || formats.includes("shapefile")
            ? ".shp"
            : undefined;

    return downloadExtensions.find(
        (suffix) => suffix !== ".zarr" && base.endsWith(suffix),
    );
}

export function downloadExtension(
    resource: Pick<Resource, "kind" | "url"> & { readonly formats?: unknown },
    download: Download,
): DownloadExtension | undefined {
    if (download.kind === "directory" || download.kind === "service") return;
    if (zarrRoot(resource, download)) return ".zarr";
    const pathname = new URL(download.url).pathname.toLowerCase();
    const formats = Array.isArray(resource.formats)
        ? resource.formats.filter(
              (format: unknown): format is string => typeof format === "string",
          )
        : [];

    const extension = namedExtension(pathname, formats);
    if (
        extension ||
        /\.(?:gz|zip|zarr|7z|bz2|xz|zst|tar|pdf|png|jpe?g|webp)$/u.test(
            pathname,
        )
    )
        return extension;

    return formatHint(download, formats);
}
