import initFieldglass, { open } from "@fieldglass/wasm/full";
import { fromArrayBuffer } from "geotiff";
import { record } from "../src/common/validation.ts";
import { loadSourceCatalog, readCatalogSource, type CatalogSource } from "../src/data/source-catalog.ts";
import { FieldError } from "../src/fields/protocols.ts";

export { loadSourceCatalog };
let wasmReady: ReturnType<typeof initFieldglass> | undefined;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function jsonReadings(source: CatalogSource, bytes: Uint8Array): string {
  const value = record(JSON.parse(new TextDecoder().decode(bytes)), source.id);
  if (source.format === "geojson") {
    const features = value.features;
    check(Array.isArray(features) && features.length > 0, `${source.id} has no example features.`);
    const properties = record(record(features[0], "Feature").properties, "Feature properties");
    if (source.id === "usgs-water-discharge") check(Number.isFinite(Number(properties.value)), "Water observation value is missing.");
    if (source.id === "eccc-river-discharge") check(typeof properties.DISCHARGE === "number", "ECCC discharge value is missing.");
    return `${features.length} data features`;
  }
  if (source.id === "nasa-power-daily-temperature") {
    const temperatures = record(record(record(value.properties, "POWER properties").parameter, "POWER parameters").T2M, "T2M");
    check(Object.keys(temperatures).length === 7 && Object.values(temperatures).every(Number.isFinite), "POWER did not return seven numerical daily values.");
    return "7 daily temperature values";
  }
  if (source.id === "noaa-coops-water-level") {
    check(Array.isArray(value.data) && value.data.length > 0, "CO-OPS observations are missing.");
    check(typeof record(value.data[0], "CO-OPS observation").v === "string", "CO-OPS native observation value is missing.");
    return `${value.data.length} station observations`;
  }
  check(Array.isArray(value.times) && value.times.length > 0 && Array.isArray(value.values), "Geomagnetic time series is missing.");
  const component = record(value.values[0], "Magnetic component");
  check(Array.isArray(component.values) && component.values.some(Number.isFinite), "Geomagnetic readings are missing.");
  return `${value.times.length} timestamps, ${value.values.length} magnetic components`;
}

export async function probeSource(source: CatalogSource, wasmUrl: string): Promise<string> {
  const read = (): Promise<Uint8Array<ArrayBuffer>> => readCatalogSource(source, fetch, AbortSignal.timeout(60_000));
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = await read(); }
  catch (error) {
    if (!(error instanceof TypeError || error instanceof FieldError && error.code === "transport"
      || error instanceof DOMException && error.name === "TimeoutError")) throw error;
    console.log(`${source.id}: ${String(error)}; retrying transport once after 1 second`);
    await new Promise(resolve => setTimeout(resolve, 1_000));
    bytes = await read();
  }
  let summary: string;
  if (source.format === "geotiff") {
    const tiff = await fromArrayBuffer(bytes.buffer);
    try {
      const image = await tiff.getImage();
      const raster = await image.readRasters({ samples: [0], interleave: true });
      const missing = image.getGDALNoData();
      check(Array.from(raster).some(value => Number.isFinite(value)
        && value !== missing && (missing === null || value !== Math.fround(missing))), "Raster contains no present numerical values.");
      summary = `${image.getWidth()}x${image.getHeight()} numerical raster`;
    } finally { await tiff.close(); }
  } else if (source.format === "netcdf") {
    await (wasmReady ??= initFieldglass({ module_or_path: new URL(wasmUrl) }));
    const handle = open(bytes);
    try {
      const variables = handle.variables();
      const names: Record<string, RegExp> = {
        "noaa-thredds-sst": /^sst$/u,
        "copernicus-marine-sst": /^sst_anomaly$/u,
        "inpe-goes-solar-radiation": /^Band1$/u,
        "aodn-glider-profiles": /^TEMP$/u,
      };
      const variable = variables.find(variable => names[source.id]?.test(variable.name));
      if (source.id === "copernicus-marine-sst" || source.id === "aodn-glider-profiles") {
        // shortcut: the map reader exposes only 1-D metadata; add a series decoder when consuming samples.
        const array = handle.undrawable().find(array => names[source.id]?.test(array.name));
        check(array?.cause.code === "too_few_dimensions" && array.cause.rank === 1,
          "Expected native one-dimensional numerical time series is missing.");
        check(!handle.undecodable().some(array => names[source.id]?.test(array.name)), "Time series uses an unsupported encoding.");
        summary = `${array.name}: native 1-D time series identified; bytes retained, samples not decoded by the map reader`;
      } else {
        check(variable, `Expected numerical variable missing from ${variables.map(variable => variable.name).join(", ")}.`);
        const alongDim = variable.dims.length - 1;
        const line = handle.decodeLine({ variable: variable.index, alongDim,
          sliceIndices: variable.dims.map((dim, index) => index === alongDim ? 0 : Math.floor(dim.length / 2)) }, { dtype: "f32" });
        check(line.stats.validCount > 0 && line.values.data.some(Number.isFinite), `${variable.name} contains no valid numerical samples.`);
        summary = `${variable.name}: ${line.stats.validCount} numerical samples (${line.units ?? "native file units"})`;
      }
    } finally { handle.close(); }
  } else if (source.format === "png" || source.format === "jpeg") {
    const image = await createImageBitmap(new Blob([bytes]));
    try { check(image.width > 0 && image.height > 0, "Empty image."); summary = `${image.width}x${image.height} rendered imagery`; }
    finally { image.close(); }
  } else if (source.format === "json" || source.format === "geojson") {
    summary = jsonReadings(source, bytes);
  } else if (source.format === "miniseed") {
    // shortcut: records remain compressed; decode with the instrument response when consuming physical samples.
    const samples = new DataView(bytes.buffer).getUint16(30, false);
    check(samples > 0, "miniSEED first record contains no samples.");
    summary = `${samples} samples in first miniSEED record; original compressed records retained`;
  } else {
    const body = new TextDecoder().decode(bytes);
    if (source.format === "tsv") check(body.includes("Age model [ka]") && /^\d+\.\d+\t[^\n]+\t-\d+/mu.test(body), "EPICA numerical proxy rows are missing.");
    else if (source.id === "noaa-gml-co2") check(/^\d{4},\d+,\d+\.\d+,\d+\.\d+/mu.test(body), "GML numerical CO2 rows are missing.");
    else check(body.startsWith("TaxNumCl,Taxonomy,") && body.split("\n").length > 2, "ScienceBase assessment table is missing.");
    summary = "native numerical table and provider metadata";
  }
  return `${source.id}: ${bytes.byteLength.toLocaleString("en")} bytes; ${summary}`;
}
