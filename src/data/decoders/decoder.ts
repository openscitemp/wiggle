import { downloadByteLimit } from "../config.ts";
import { readBody } from "../access/transport.ts";
import { byteStream, type ByteSource } from "../compression/stream.ts";

export type Decoder<T extends object, Source = ByteSource> = (
    source: Source,
    signal?: AbortSignal,
) => T | Promise<T>;

export function bufferedBytes(
    source: ByteSource,
    signal = new AbortController().signal,
): Promise<Uint8Array<ArrayBuffer>> {
    return readBody(
        new Response(byteStream(source)),
        downloadByteLimit,
        signal,
    );
}
