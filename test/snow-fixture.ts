import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import h5wasm from "h5wasm/node";

export const snowJanuaryAsset = "GMASI-Snowice-2km_v1r0_blend_s202501150000000_e202501152359599_c202501160000000.nc";
export const snowJulyAsset = "GMASI-Snowice-2km_v1r0_blend_s202507210000000_e202507212359599_c202507220000000.nc";
export const snowCatalog = `<a href="${snowJanuaryAsset}">January</a><a href="${snowJulyAsset}">July</a>`;
export const snowManifest = {
  sources: [{
    type: "autosnow",
    name: "Test AutoSnow",
    citationUrl: "https://example.test/snow",
    catalogUrl: "../snow/",
    year: 2025,
    arcSeconds: 72,
    surface: "Test daily snow cover",
  }],
};

export async function snowFixture(values: Int8Array | Uint8Array): Promise<Buffer> {
  await h5wasm.ready;
  const directory = await mkdtemp(resolve(tmpdir(), "wiggle-snow-"));
  const path = resolve(directory, "fixture.nc");
  try {
    const file = new h5wasm.File(path, "w");
    try {
      file.create_dataset({ name: "SnowIceMap", data: values, shape: [2, 4] });
    } finally {
      file.close();
    }
    return await readFile(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
