import {
    downloadCompression,
    downloadExtension,
    type DownloadExtension,
} from "../../common/download-format.ts";
import { downloadDecompressors } from "../compression/index.ts";
import { boundedStream } from "../compression/stream.ts";
import { downloadByteLimit } from "../config.ts";
import { downloadDecoders } from "../decoders/registry.ts";
import { DataError } from "../protocol.ts";
import { request } from "../transport.ts";

type FileExtension = Exclude<DownloadExtension, ".zarr">;
type Container<Extension extends FileExtension> = Awaited<
    ReturnType<Awaited<ReturnType<(typeof downloadDecoders)[Extension]>>>
>;
type DownloadOptions = Readonly<{
    extension?: FileExtension;
    signal?: AbortSignal;
}>;

export function loadDownload<Extension extends FileExtension>(
    url: string,
    options: DownloadOptions & { extension: Extension },
): Promise<Container<Extension>>;
export function loadDownload(
    url: string,
    options?: DownloadOptions,
): Promise<object>;

export async function loadDownload(
    input: string,
    options: DownloadOptions = {},
): Promise<object> {
    const url = downloadUrl(input);
    const file = { kind: "file" as const, url: url.href };
    const extension = options.extension ?? downloadExtension(file, file);
    if (!extension || extension === ".zarr")
        throw new DataError(
            "invalid-selection",
            "No decoder is registered for this download.",
        );
    const source = await downloadStream(url, options.signal);

    return decodeStream(
        extension,
        downloadCompression(url),
        source.body,
        source.signal,
    );
}

function downloadUrl(input: string): URL {
    const url = URL.parse(input);
    if (!url || url.protocol !== "https:" || url.username || url.password)
        throw new DataError(
            "invalid-selection",
            "Expected an anonymous HTTPS download.",
        );

    return url;
}

async function downloadStream(url: URL, signal = new AbortController().signal) {
    const response = await request(url.href, signal, { mode: "cors" });

    if (response.status !== 200 || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw new DataError(
            "unsupported-response",
            "Expected a complete download stream.",
        );
    }

    if (Number(response.headers.get("content-length")) > downloadByteLimit) {
        void response.body.cancel().catch(() => {});
        throw new DataError(
            "byte-limit",
            "The download exceeds its byte limit.",
        );
    }

    return { body: boundedStream(response.body, downloadByteLimit), signal };
}

async function decodeStream(
    extension: FileExtension,
    compression: ReturnType<typeof downloadCompression>,
    source: ReadableStream<Uint8Array<ArrayBuffer>>,
    signal: AbortSignal,
): Promise<object> {
    if (compression === ".zip") {
        if (extension !== ".shp")
            throw new DataError(
                "unsupported-response",
                "Select a decoder for the ZIP archive.",
            );
        const unzip = await downloadDecompressors[".zip"]();
        const decode = await downloadDecoders[".shp"]();

        return decode(await unzip(source, signal), signal);
    }

    const decode = await downloadDecoders[extension]();
    if (compression !== ".gz") return decode(source, signal);
    const gunzip = await downloadDecompressors[".gz"]();

    return decode(gunzip(source, signal), signal);
}
