import type { Dataset, File } from "h5wasm";
import { detachFetcher } from "../common/fetch.ts";
import type { GeoPoint } from "../domain/geo.ts";
import { snowObservationDate, snowPosition } from "../domain/snow.ts";
import { parseSnowManifest } from "./manifest.ts";
import type { SnowCoverage, SnowDataset, SnowManifest, SourceMetadata } from "./protocols.ts";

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

export class AutoSnowDataset implements SnowDataset {
  readonly source: SourceMetadata;
  readonly year: number;
  private archive?: Map<string, string>;
  private cached?: Frame;
  private readonly fetcher: typeof fetch;

  private constructor(
    private readonly catalogUrl: URL,
    manifest: SnowManifest,
    fetcher: typeof fetch,
    private readonly open: OpenRaster,
  ) {
    this.fetcher = detachFetcher(fetcher);
    this.year = manifest.year;
    const { name, citationUrl } = manifest.source;
    this.source = { name, citationUrl, arcSeconds: 72, surface: "Daily satellite-derived land snow" };
  }

  static async load(url: URL, fetcher: typeof fetch = fetch, open: OpenRaster = openRaster): Promise<AutoSnowDataset> {
    const response = await fetcher(url);
    if (!response.ok) throw new Error("The snow manifest could not be loaded.");
    const payload: unknown = await response.json();
    const manifest = parseSnowManifest(payload);
    return new AutoSnowDataset(new URL(manifest.source.catalogUrl, url), manifest, fetcher, open);
  }

  async overview(day: number, signal?: AbortSignal): Promise<SnowCoverage | null> {
    return await this.readFrame(day, signal, frame => {
      const stride = Math.max(1, Math.floor(frame.width / OVERVIEW_WIDTH));
      const midpoint = Math.floor(stride / 2);
      return {
        values: this.values(frame, [[midpoint, frame.height, stride], [midpoint, frame.width, stride]]),
        assetUrl: frame.url.href,
        nativeArcSeconds: 360 * 3_600 / frame.width,
        height: Math.ceil((frame.height - midpoint) / stride),
        width: Math.ceil((frame.width - midpoint) / stride),
      };
    }) ?? null;
  }

  async at(day: number, { longitude, latitude }: GeoPoint, signal?: AbortSignal): Promise<number> {
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
      throw new Error("Invalid snow observation location.");
    }
    return await this.readFrame(day, signal, frame => {
      const [row, column] = snowPosition(frame.width, frame.height, longitude, latitude);
      return this.values(frame, [[row, row + 1], [column, column + 1]])[0];
    }) ?? Number.NaN;
  }

  private values(frame: Frame, ranges: Parameters<Dataset["slice"]>[0]): Uint8Array<ArrayBuffer> {
    const values = frame.data.slice(ranges);
    if (!(values instanceof Uint8Array)) throw new Error("AutoSnow returned invalid classifications.");
    return Uint8Array.from(values);
  }

  private async readFrame<Result>(
    day: number, signal: AbortSignal | undefined, read: (frame: Frame) => Result,
  ): Promise<Result | undefined> {
    signal?.throwIfAborted();
    const date = snowObservationDate(this.year, day).toISOString().slice(0, 10).replaceAll("-", "");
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
