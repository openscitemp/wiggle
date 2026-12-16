import { DataError } from "../protocol.ts";

export type ByteSource =
    Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array<ArrayBuffer>>;

export function byteStream(
    source: ByteSource,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    return source instanceof Uint8Array ? new Blob([source]).stream() : source;
}

export function boundedStream(
    source: ByteSource,
    limit: number,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    let size = 0;

    return byteStream(source).pipeThrough(
        new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
            transform(chunk, controller) {
                size += chunk.byteLength;
                if (size > limit)
                    throw new DataError(
                        "byte-limit",
                        "The data stream exceeds its byte limit.",
                    );
                controller.enqueue(chunk);
            },
        }),
    );
}
