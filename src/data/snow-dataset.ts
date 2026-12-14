import { fromArrayBuffer } from "geotiff";
import { detachFetcher } from "../common/fetch.ts";
import { parseSnowManifest } from "./manifest.ts";
import { SnowSimulator } from "./snow-model.ts";
import type {
  ProgressReporter, SnowFrame, SnowManifest, SnowModel, SnowQuery, SourceMetadata,
} from "./protocols.ts";

const MONTHS = 12;
const MAX_CELLS = 1_048_576;

interface ClimateGrid {
  precipitation: Float32Array[];
  temperature: Float32Array[];
}

function validateQuery(query: SnowQuery): void {
  if (!Number.isInteger(query.dayOfYear) || query.dayOfYear < 1 || query.dayOfYear > 365
    || query.longitudes.length === 0 || query.latitudes.length === 0
    || query.longitudes.length * query.latitudes.length > MAX_CELLS
    || !Array.from(query.longitudes).every(Number.isFinite)
    || !Array.from(query.latitudes).every(Number.isFinite)) {
    throw new Error("Invalid snow query.");
  }
  for (let index = 1; index < query.longitudes.length; index++) {
    if ((query.longitudes[index] ?? 0) <= (query.longitudes[index - 1] ?? 0)) {
      throw new Error("Snow query longitudes must increase.");
    }
  }
  for (let index = 1; index < query.latitudes.length; index++) {
    if ((query.latitudes[index] ?? 0) >= (query.latitudes[index - 1] ?? 0)) {
      throw new Error("Snow query latitudes must decrease.");
    }
  }
}

function edges(values: Float64Array, minimum: number, maximum: number): [number, number] {
  const first = values[0];
  const last = values[values.length - 1];
  if (first === undefined || last === undefined) throw new Error("A climate grid must have coordinates.");
  const spacing = values.length === 1 ? maximum - minimum : Math.abs((last - first) / (values.length - 1));
  return [Math.max(minimum, Math.min(first, last) - spacing / 2),
    Math.min(maximum, Math.max(first, last) + spacing / 2)];
}

function sourceMetadata(manifest: SnowManifest): SourceMetadata {
  const { name, citationUrl, arcSeconds } = manifest.source;
  return { name, citationUrl, arcSeconds, surface: "Global climate normals" };
}

export class ClimateSnowDataset implements SnowModel {
  readonly height: number;
  readonly modelCitationUrl: string;
  readonly modelName: string;
  readonly source: SourceMetadata;
  readonly width: number;
  private climate?: { key: string; value: Promise<ClimateGrid> };

  private constructor(
    private readonly manifest: SnowManifest,
    private readonly baseUrl: URL,
    fetcher: typeof fetch,
  ) {
    this.fetcher = detachFetcher(fetcher);
    this.width = manifest.width;
    this.height = manifest.height;
    this.modelName = manifest.modelName;
    this.modelCitationUrl = manifest.modelCitationUrl;
    this.source = sourceMetadata(manifest);
  }

  private readonly fetcher: typeof fetch;

  static async load(url: URL, fetcher: typeof fetch = fetch): Promise<ClimateSnowDataset> {
    const response = await fetcher(url);
    if (!response.ok) throw new Error("The snow manifest could not be loaded.");
    const payload: unknown = await response.json();
    return new ClimateSnowDataset(parseSnowManifest(payload), url, fetcher);
  }

  async sample(query: SnowQuery, signal?: AbortSignal, progress?: ProgressReporter): Promise<SnowFrame> {
    validateQuery(query);
    const key = `${Array.from(query.longitudes).join(",")}|${Array.from(query.latitudes).join(",")}`;
    if (this.climate?.key !== key) {
      const value = this.loadClimate(query, signal, percentage => progress?.(percentage * 0.8));
      this.climate = { key, value };
      void value.catch(() => {
        if (this.climate?.value === value) this.climate = undefined;
      });
    }
    const climate = await this.climate.value;
    signal?.throwIfAborted();
    return this.simulate(climate, query, signal, progress);
  }

  private async loadClimate(
    query: SnowQuery,
    signal: AbortSignal | undefined,
    progress: ProgressReporter,
  ): Promise<ClimateGrid> {
    let completed = 0;
    const loaded = (): void => progress(100 * ++completed / (2 * MONTHS));
    const temperature = await this.loadVariable(
      this.manifest.source.temperatureVariable, query, signal, loaded,
    );
    const precipitation = await this.loadVariable(
      this.manifest.source.precipitationVariable, query, signal, loaded,
    );
    return { temperature, precipitation };
  }

  private loadVariable(
    variable: string,
    query: SnowQuery,
    signal: AbortSignal | undefined,
    loaded: () => void,
  ): Promise<Float32Array[]> {
    return Promise.all(Array.from({ length: MONTHS }, async (_, index) => {
      const url = this.exportUrl(variable, index + 1, query);
      const response = await this.fetcher(url, { signal });
      if (!response.ok) throw new Error(`${this.manifest.source.name} returned HTTP ${response.status}.`);
      const tiff = await fromArrayBuffer(await response.arrayBuffer());
      const image = await tiff.getImage();
      if (image.getWidth() !== query.longitudes.length || image.getHeight() !== query.latitudes.length) {
        throw new Error(`${this.manifest.source.name} returned the wrong climate grid size.`);
      }
      const raster = await image.readRasters({ samples: [0], interleave: true, signal });
      loaded();
      return Float32Array.from(raster);
    }));
  }

  private exportUrl(variable: string, month: number, query: SnowQuery): URL {
    const [west, east] = edges(query.longitudes, -180, 180);
    const [south, north] = edges(query.latitudes, -90, 90);
    const serviceUrl = new URL(this.manifest.source.serviceUrl, this.baseUrl);
    const url = new URL(`${serviceUrl.href.replace(/\/$/u, "")}/exportImage`);
    url.searchParams.set("bbox", `${west},${south},${east},${north}`);
    url.searchParams.set("bboxSR", "4326");
    url.searchParams.set("imageSR", "4326");
    url.searchParams.set("adjustAspectRatio", "false");
    url.searchParams.set("size", `${query.longitudes.length},${query.latitudes.length}`);
    url.searchParams.set("format", "tiff");
    url.searchParams.set("pixelType", "F32");
    url.searchParams.set("interpolation", "RSP_BilinearInterpolation");
    url.searchParams.set("mosaicRule", JSON.stringify({
      mosaicMethod: "esriMosaicCenter",
      multidimensionalDefinition: [{
        variableName: variable,
        dimensionName: "month",
        values: [month],
        isSlice: true,
      }],
      mosaicOperation: "MT_FIRST",
    }));
    url.searchParams.set("f", "image");
    return url;
  }

  private async simulate(
    climate: ClimateGrid,
    query: SnowQuery,
    signal: AbortSignal | undefined,
    progress: ProgressReporter | undefined,
  ): Promise<SnowFrame> {
    const size = query.longitudes.length * query.latitudes.length;
    const snowWaterEquivalent = new Float32Array(size);
    const snowDays = new Uint16Array(size);
    const persistent = new Uint8Array(size);
    const monthlyTemperature = new Float64Array(MONTHS);
    const monthlyPrecipitation = new Float64Array(MONTHS);
    const simulator = new SnowSimulator();
    for (let row = 0; row < query.latitudes.length; row++) {
      if (row % 8 === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
        signal?.throwIfAborted();
        progress?.(80 + 20 * row / query.latitudes.length);
      }
      for (let column = 0; column < query.longitudes.length; column++) {
        const cell = row * query.longitudes.length + column;
        let valid = true;
        for (let month = 0; month < MONTHS; month++) {
          const temperature = climate.temperature[month]?.[cell];
          const precipitation = climate.precipitation[month]?.[cell];
          if (temperature === undefined || precipitation === undefined
            || !Number.isFinite(temperature) || !Number.isFinite(precipitation)
            || temperature <= -900 || precipitation <= -900) {
            valid = false;
            break;
          }
          monthlyTemperature[month] = temperature;
          monthlyPrecipitation[month] = precipitation;
        }
        if (!valid) {
          snowWaterEquivalent[cell] = Number.NaN;
          continue;
        }
        const result = simulator.simulate(monthlyTemperature, monthlyPrecipitation, query.dayOfYear);
        snowWaterEquivalent[cell] = result.snowWaterEquivalent;
        snowDays[cell] = result.snowDays;
        persistent[cell] = Number(result.persistent);
      }
    }
    progress?.(100);
    return { snowWaterEquivalent, snowDays, persistent };
  }
}
