import { combine, parseDbf, parseShp } from "shpjs";
import { DataError } from "../protocol.ts";
import type { ByteSource } from "../compression/stream.ts";
import { bufferedBytes, type Decoder } from "./decoder.ts";

type Layer = ReturnType<typeof combine>;
const defaultEncoding = new TextEncoder().encode("windows-1252").buffer;

function buffer(bytes: Uint8Array): ArrayBuffer {
    return Uint8Array.from(bytes).buffer;
}

function layers(components: ReadonlyMap<string, Uint8Array>): Layer[] {
    const out: Layer[] = [];
    const text = new TextDecoder();

    for (const [name, shp] of components) {
        if (!name.endsWith(".shp")) continue;
        const stem = name.slice(0, -4);
        const dbf = components.get(stem + ".dbf");
        const cpg = components.get(stem + ".cpg");
        const prj = components.get(stem + ".prj");
        const shapes = parseShp(buffer(shp), prj && text.decode(prj));
        const attributes = dbf
            ? parseDbf(buffer(dbf), cpg ? buffer(cpg) : defaultEncoding)
            : [];

        out.push(combine([shapes, attributes]));
    }

    if (!out.length)
        throw new DataError(
            "unsupported-response",
            "The archive contains no shapefile.",
        );

    return out;
}

type ShapefileSource = ByteSource | ReadonlyMap<string, Uint8Array>;

export const decode: Decoder<Layer | Layer[], ShapefileSource> = async (
    source,
    signal,
) =>
    source instanceof Uint8Array || source instanceof ReadableStream
        ? combine([parseShp((await bufferedBytes(source, signal)).buffer), []])
        : layers(source);
