import type { CompressionExtension } from "../../common/download-format.ts";

export const downloadDecompressors = {
    ".gz": async () => (await import("./gzip.ts")).decompress,
    ".zip": async () => (await import("./zip.ts")).decompress,
} as const satisfies Record<CompressionExtension, () => Promise<unknown>>;
