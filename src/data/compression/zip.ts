import { Unzip, UnzipInflate } from "fflate";
import { downloadByteLimit } from "../config.ts";
import { DataError } from "../protocol.ts";
import { boundedStream, type ByteSource } from "./stream.ts";

function join(
    chunks: readonly Uint8Array[],
    size: number,
): Uint8Array<ArrayBuffer> {
    const output = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return output;
}

export async function decompress(source: ByteSource, signal?: AbortSignal) {
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    let count = 0;
    let size = 0;
    const archive = new Unzip((file) => {
        if (++count > 64 || (file.originalSize ?? 0) + size > downloadByteLimit)
            throw new DataError(
                "byte-limit",
                "ZIP exceeds its expansion limit.",
            );
        const chunks: Uint8Array[] = [];
        let length = 0;

        file.ondata = (error, chunk, final) => {
            if (error) throw error;
            size += chunk.byteLength;
            length += chunk.byteLength;
            if (size > downloadByteLimit)
                throw new DataError(
                    "byte-limit",
                    "ZIP exceeds its expansion limit.",
                );
            chunks.push(chunk);
            if (final) files.set(file.name.toLowerCase(), join(chunks, length));
        };

        file.start();
    });

    archive.register(UnzipInflate);
    const reader = boundedStream(source, downloadByteLimit).getReader();

    try {
        for (;;) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            // Bound the amount of compressed input a single inflate step can expand.
            for (let offset = 0; offset < value.length; offset += 4096)
                archive.push(value.subarray(offset, offset + 4096));
        }

        archive.push(new Uint8Array(), true);

        return files;
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}
