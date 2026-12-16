import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import initFieldglass from "@fieldglass/wasm/full";
import { zipSync } from "fflate";
import { writeArrayBuffer } from "geotiff";
import { loadDownload } from "../src/data/access/download.ts";
import { downloadDecompressors } from "../src/data/compression/index.ts";
import { downloadByteLimit } from "../src/data/config.ts";
import { downloadDecoders } from "../src/data/decoders/registry.ts";
import { zarrFixture } from "./zarr-fixture.ts";

test("reads JSON and JSON Lines into object containers", async () => {
    const [json, lines] = await Promise.all([
        downloadDecoders[".json"](),
        downloadDecoders[".jsonl"](),
    ]);

    const encode = (value: string) => new TextEncoder().encode(value);
    assert.deepEqual(await json(encode('{"sample":10}')), { sample: 10 });
    assert.deepEqual(await lines(encode('{"sample":10}\n{"sample":20}\n')), [
        { sample: 10 },
        { sample: 20 },
    ]);
    await assert.rejects(async () => json(encode("42")), /object or array/);
});

test("opens NetCDF, gzipped NetCDF, and Zarr using typed Fieldglass handles", async () => {
    const wasm = await readFile(
        new URL(
            import.meta
                .resolve("@fieldglass/wasm/full/fieldglass_wasm_bg.wasm"),
        ),
    );

    await initFieldglass({ module_or_path: wasm });
    const bytes = Buffer.from(
        "Q0RGAQAAAAAAAAAKAAAAAgAAAAF5AAAAAAAAAgAAAAF4AAAAAAAAAgAAAAAAAAAAAAAACwAAAAEAAAAGc2FtcGxlAAAAAAACAAAAAAAAAAEAAAAAAAAAAAAAAAMAAAAIAAAAZAAKABQAHgAo",
        "base64",
    );

    const netcdf = await downloadDecoders[".nc"]();
    const gunzip = await downloadDecompressors[".gz"]();

    for (const handle of [
        await netcdf(bytes),
        await netcdf(gunzip(gzipSync(bytes))),
    ]) {
        try {
            assert.equal(handle.format(), "netcdf");
            const slice = handle.decodeLine({
                variable: 0,
                alongDim: 1,
                sliceIndices: [0, 0],
            });

            assert.deepEqual(Array.from(slice.values.data), [10, 20]);
        } finally {
            handle.close();
        }
    }

    const zarr = await downloadDecoders[".zarr"]();
    const handle = await zarr(zarrFixture);

    try {
        assert.equal(handle.format(), "zarr");
        assert(handle.variables().some(({ name }) => name === "wind"));
    } finally {
        handle.close();
    }
});

test("opens TIFF pixels and zipped Shapefile geometry as library containers", async () => {
    const tiff = await downloadDecoders[".tif"]();
    const file = await tiff(
        new Uint8Array(
            writeArrayBuffer([10, 20], {
                width: 2,
                height: 1,
                SamplesPerPixel: 1,
            }),
        ),
    );

    try {
        const image = await file.getImage();
        const values = await image.readRasters({ interleave: true });
        assert.deepEqual(Array.from(values), [10, 20]);
    } finally {
        await file.close();
    }

    const point = new Uint8Array(128);
    const header = new DataView(point.buffer);
    header.setInt32(0, 9994);
    header.setInt32(24, 64);
    header.setInt32(28, 1000, true);
    header.setInt32(32, 1, true);
    header.setInt32(100, 1);
    header.setInt32(104, 10);
    header.setInt32(108, 1, true);
    header.setFloat64(112, 12, true);
    header.setFloat64(120, 45, true);
    const unzip = await downloadDecompressors[".zip"]();
    const shapefile = await downloadDecoders[".shp"]();
    const result = await shapefile(
        await unzip(zipSync({ "sample.shp": point })),
    );

    assert(Array.isArray(result));
    assert.deepEqual(result[0]?.features[0]?.geometry, {
        type: "Point",
        coordinates: [12, 45],
    });
});

test("streams a chunked .csv.gz response through gzip into the CSV decoder", async (t) => {
    const contents = gzipSync(
        'title,value\r\n"two\r\nlines",42\r\n"Température",17\r\n',
    );

    let offset = 0;
    const response = new Response(
        new ReadableStream<Uint8Array>({
            pull(controller) {
                if (offset === contents.byteLength) {
                    controller.close();

                    return;
                }

                const end = Math.min(offset + 3, contents.byteLength);
                controller.enqueue(contents.subarray(offset, end));
                offset = end;
            },
        }),
        { headers: { "content-type": "application/gzip" } },
    );

    t.mock.method(response, "arrayBuffer", async () => {
        throw new Error("The loader must use the response stream.");
    });
    t.mock.method(globalThis, "fetch", async () => response);
    assert.deepEqual(
        await loadDownload("https://archive.example.test/values.csv.gz"),
        [
            ["title", "value"],
            ["two\r\nlines", "42"],
            ["Température", "17"],
        ],
    );
});

test("applies the same byte limit before downloading and after gzip expansion", async (t) => {
    const response = new Response("a,b", {
        headers: { "content-length": String(downloadByteLimit + 1) },
    });

    t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(
        loadDownload("https://archive.example.test/large.csv"),
        /exceeds its byte limit/,
    );

    const gunzip = await downloadDecompressors[".gz"]();
    const archive = gzipSync(Buffer.alloc(downloadByteLimit + 1));
    await assert.rejects(
        new Response(gunzip(archive)).arrayBuffer(),
        /exceeds its byte limit/,
    );
});
