import type { Dataset, File } from "h5wasm";
import { createDriverFactory } from "../common/drivers.ts";
import { detachFetcher } from "../common/fetch.ts";
import { positiveInteger, text } from "../common/validation.ts";
import type { GeoPoint } from "../domain/geo.ts";
import { snowPosition } from "../domain/snow.ts";
import { parseSnowManifest } from "./manifest.ts";
import type {
  CoverageFrame, CoverageSample, SnowSourceDefinition, SourceMetadata, TemporalCoverageDataset, TemporalPosition,
} from "./protocols.ts";

const OVERVIEW_WIDTH = 720;
const OBSERVATION_FILE = /href="(GMASI-Snowice-2km_v1r0_blend_s(\d{8})0000000_e\2\d{7}_c\d{15}\.nc)"/gu;

interface SnowRaster {
  data: Dataset;
  dispose(): void;
}

type OpenRaster = (buffer: ArrayBuffer) => Promise<SnowRaster>;

async function openRaster(buffer: ArrayBuffer): Promise<SnowRaster> {
  const { Dataset, File, ready } = await import("h5wasm");
  const { FS } = await ready;
  if (!FS) throw new Error("Unable to initialize the NetCDF reader.");
  const path = `/snow-${crypto.randomUUID()}.nc`;
  FS.writeFile(path, new Uint8Array(buffer));
  let file: File | undefined;
  const dispose = (): void => {
    file?.close();
    FS.unlink(path);
  };
  try {
    file = new File(path, "r");
    const data = file.get("SnowIceMap");
    if (!(data instanceof Dataset) || data.shape?.length !== 2 || data.metadata.size !== 1
      || data.metadata.signed) throw new Error("AutoSnow returned an invalid classification grid.");
    return { data, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

type Frame = SnowRaster & { url: URL; width: number; height: number };

const observationDate = new Intl.DateTimeFormat("en", {
  day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});

function observationTimes(year: number): TemporalPosition[] {
  const times: TemporalPosition[] = [];
  for (let time = Date.UTC(year, 0, 1); new Date(time).getUTCFullYear() === year; time += 86_400_000) {
    const date = new Date(time);
    times.push({ key: date.toISOString().slice(0, 10), label: observationDate.format(date) });
  }
  return times;
}

function coverageSample(classification: number | undefined): CoverageSample {
  if (classification === 1) return { status: "available", value: 0 };
  if (classification === 2) return { status: "available", value: 1 };
  if (classification === 0 || classification === 3 || classification === 110) return { status: "outside" };
  return { status: "unknown" };
}

class AutoSnowDataset implements TemporalCoverageDataset {
  readonly sources: readonly SourceMetadata[];
  readonly times: readonly TemporalPosition[];
  private archive?: Map<string, string>;
  private cached?: Frame;
  private readonly fetcher: typeof fetch;
  private readonly source: SourceMetadata;
  private readonly year: number;

  private constructor(
    private readonly catalogUrl: URL,
    definition: SnowSourceDefinition,
    fetcher: typeof fetch,
    private readonly open: OpenRaster,
  ) {
    this.fetcher = detachFetcher(fetcher);
    this.year = positiveInteger(definition.year, "AutoSnow source year");
    this.times = observationTimes(this.year);
    const { name, citationUrl, arcSeconds, surface, notice } = definition;
    this.source = { name, citationUrl, arcSeconds, surface, notice };
    this.sources = [this.source];
  }

  static create(
    definition: SnowSourceDefinition,
    manifestUrl: URL,
    fetcher: typeof fetch,
    open: OpenRaster = openRaster,
  ): AutoSnowDataset {
    return new AutoSnowDataset(
      new URL(text(definition.catalogUrl, "AutoSnow source catalogUrl"), manifestUrl),
      definition,
      fetcher,
      open,
    );
  }

  async overview(time: string, signal?: AbortSignal): Promise<CoverageFrame | null> {
    return await this.readFrame(time, signal, frame => {
      const stride = Math.max(1, Math.floor(frame.width / OVERVIEW_WIDTH));
      const midpoint = Math.floor(stride / 2);
      return {
        values: this.coverage(frame, [[midpoint, frame.height, stride], [midpoint, frame.width, stride]]),
        assetUrl: frame.url.href,
        nativeArcSeconds: 360 * 3_600 / frame.width,
        source: this.source,
        height: Math.ceil((frame.height - midpoint) / stride),
        width: Math.ceil((frame.width - midpoint) / stride),
      };
    }) ?? null;
  }

  async at(time: string, { longitude, latitude }: GeoPoint, signal?: AbortSignal): Promise<CoverageSample> {
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
      throw new Error("Invalid snow observation location.");
    }
    return await this.readFrame(time, signal, frame => {
      const [row, column] = snowPosition(frame.width, frame.height, longitude, latitude);
      return coverageSample(this.classifications(frame, [[row, row + 1], [column, column + 1]])[0]);
    }) ?? { status: "unknown" };
  }

  private classifications(frame: Frame, ranges: Parameters<Dataset["slice"]>[0]): Uint8Array<ArrayBuffer> {
    const values = frame.data.slice(ranges);
    if (!(values instanceof Uint8Array)) throw new Error("AutoSnow returned invalid classifications.");
    return Uint8Array.from(values);
  }

  private coverage(frame: Frame, ranges: Parameters<Dataset["slice"]>[0]): Float32Array<ArrayBuffer> {
    return Float32Array.from(this.classifications(frame, ranges), value => {
      const sample = coverageSample(value);
      return sample.status === "available" ? sample.value : Number.NaN;
    });
  }

  private async readFrame<Result>(
    time: string, signal: AbortSignal | undefined, read: (frame: Frame) => Result,
  ): Promise<Result | undefined> {
    signal?.throwIfAborted();
    if (!this.times.some(position => position.key === time)) {
      throw new Error("Observation time is outside the source range.");
    }
    const date = time.replaceAll("-", "");
    if (!this.archive) {
      const response = await this.fetcher(this.catalogUrl, { signal });
      if (!response.ok) throw new Error(`AutoSnow catalog returned HTTP ${response.status}.`);
      const archive = new Map<string, string>();
      const html = await response.text();
      for (const [, file, key] of html.matchAll(OBSERVATION_FILE)) {
        if (file && key?.startsWith(String(this.year))) archive.set(key, file);
      }
      if (!archive.size) throw new Error("AutoSnow catalog contains no daily files.");
      this.archive = archive;
    }
    signal?.throwIfAborted();
    const file = this.archive.get(date);
    if (!file) return undefined;
    const url = new URL(file, this.catalogUrl);
    if (this.cached?.url.href === url.href) return read(this.cached);
    const response = await this.fetcher(url, { signal });
    if (!response.ok) throw new Error(`AutoSnow returned HTTP ${response.status}.`);
    const raster = await this.open(await response.arrayBuffer());
    const [height = 0, width = 0] = raster.data.shape ?? [];
    if (signal?.aborted || height < 1 || width !== height * 2) {
      raster.dispose();
      signal?.throwIfAborted();
      throw new Error("AutoSnow returned unexpected grid dimensions.");
    }
    this.cached?.dispose();
    this.cached = { ...raster, url, height, width };
    return read(this.cached);
  }
}

const createSnowDataset = createDriverFactory<SnowSourceDefinition, [URL, typeof fetch], TemporalCoverageDataset>([
  {
    type: "autosnow",
    create: (definition, manifestUrl, fetcher) => AutoSnowDataset.create(definition, manifestUrl, fetcher),
  },
], "snow source");

class SnowSeries implements TemporalCoverageDataset {
  readonly sources: readonly SourceMetadata[];
  readonly times: readonly TemporalPosition[];
  private readonly sourceByTime = new Map<string, TemporalCoverageDataset>();
  private readonly timeByKey = new Map<string, TemporalPosition>();

  constructor(datasets: readonly TemporalCoverageDataset[]) {
    this.sources = datasets.flatMap(dataset => dataset.sources);
    for (const dataset of datasets) {
      for (const time of dataset.times) {
        if (!this.sourceByTime.has(time.key)) {
          this.sourceByTime.set(time.key, dataset);
          this.timeByKey.set(time.key, time);
        }
      }
    }
    this.times = [...this.timeByKey.values()].sort((first, second) => first.key.localeCompare(second.key));
  }

  overview(time: string, signal?: AbortSignal): Promise<CoverageFrame | null> {
    return this.datasetAt(time).overview(time, signal);
  }

  at(time: string, location: GeoPoint, signal?: AbortSignal): Promise<CoverageSample> {
    return this.datasetAt(time).at(time, location, signal);
  }

  private datasetAt(time: string): TemporalCoverageDataset {
    const dataset = this.sourceByTime.get(time);
    if (!dataset) throw new Error("Coverage time is outside the available source ranges.");
    return dataset;
  }
}

export async function loadSnowDataset(
  url: URL,
  fetcher: typeof fetch = fetch,
): Promise<TemporalCoverageDataset> {
  const response = await fetcher(url);
  if (!response.ok) throw new Error("The snow manifest could not be loaded.");
  const payload: unknown = await response.json();
  const datasets = parseSnowManifest(payload).sources.map(source => createSnowDataset(source, url, fetcher));
  return new SnowSeries(datasets);
}
