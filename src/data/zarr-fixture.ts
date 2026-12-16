export const zarrFixture = new Map<string, Uint8Array<ArrayBuffer>>();
const metadata = new Map<string, unknown>([
    [".zgroup", { zarr_format: 2 }],
    [".zattrs", {}],
]);

function fixtureArray(
    name: string,
    shape: number[],
    chunks: number[],
    dimensions: string[],
    dtype: string,
    attributes: object,
) {
    metadata.set(`${name}/.zarray`, {
        zarr_format: 2,
        shape,
        chunks,
        dtype,
        filters: null,
        compressor: null,
        order: "C",
        dimension_separator: ".",
        fill_value: dtype === "<i2" ? -32767 : null,
    });
    metadata.set(`${name}/.zattrs`, {
        _ARRAY_DIMENSIONS: dimensions,
        ...attributes,
    });
}

fixtureArray("time", [2], [2], ["time"], "<f8", {
    standard_name: "time",
    units: "days since 2024-01-01",
    axis: "T",
});
fixtureArray("latitude", [4], [4], ["latitude"], "<f8", {
    standard_name: "latitude",
    units: "degrees_north",
    axis: "Y",
});
fixtureArray("longitude", [6], [6], ["longitude"], "<f8", {
    standard_name: "longitude",
    units: "degrees_east",
    axis: "X",
});
fixtureArray(
    "wind",
    [2, 4, 6],
    [1, 2, 2],
    ["time", "latitude", "longitude"],
    "<i2",
    {
        units: "m s-1",
        scale_factor: 0.5,
        add_offset: 10,
        missing_value: -32767,
    },
);

function numeric(
    values: readonly number[],
    width: 2 | 8,
): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(values.length * width);
    const view = new DataView(bytes.buffer);
    values.forEach((value, index) => {
        if (width === 2) view.setInt16(index * width, value, true);
        else view.setFloat64(index * width, value, true);
    });

    return bytes;
}

zarrFixture.set(
    ".zmetadata",
    new TextEncoder().encode(
        JSON.stringify({
            zarr_consolidated_format: 1,
            metadata: Object.fromEntries(metadata),
        }),
    ),
);
zarrFixture.set("time/0", numeric([0, 1], 8));
zarrFixture.set("latitude/0", numeric([45, 46, 47, 48], 8));
zarrFixture.set("longitude/0", numeric([-40, -39, -38, -37, -36, -35], 8));
zarrFixture.set("wind/1.0.0", numeric([0, 4, -32767, 8], 2));
