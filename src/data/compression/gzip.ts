import { downloadByteLimit } from "../config.ts";
import { boundedStream, byteStream, type ByteSource } from "./stream.ts";

export function decompress(source: ByteSource, signal?: AbortSignal) {
    const compressed: ReadableStream<BufferSource> = byteStream(source);

    const expanded = compressed.pipeThrough(
        new DecompressionStream("gzip"),
        signal ? { signal } : undefined,
    );

    return boundedStream(expanded, downloadByteLimit);
}
