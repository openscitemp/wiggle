import { TerrainGrid, WORLD } from "../domain/geo.ts";
import type { TerrainModel } from "../data/protocols.ts";
import { boundsQuery } from "../data/queries.ts";
import { rasterTopology, regularCell } from "./coordinates.ts";
import { contoursFromRaster } from "./contours.ts";
import { FieldError, type FieldDataset, type FieldMetadata, type FieldProbe, type FieldProbeRequest,
  type FieldReadRequest, type FieldBatch } from "./protocols.ts";

/** The loaded, fixed terrain overview; detail-source switches do not change a simulation's forcing. */
export class TerrainFieldDataset implements FieldDataset {
  readonly metadata: FieldMetadata;
  private readonly terrain: TerrainGrid;
  private readonly lifetime = new AbortController();

  constructor(terrain: Pick<TerrainModel, "info" | "heights" | "overview">) {
    this.terrain = new TerrainGrid(terrain.info, terrain.heights);
    this.metadata = { defaultKind: "scalar", format: "derived", id: "terrain-overview", name: "Terrain overview elevation · EGM2008",
      provenance: [{ id: terrain.overview.citationUrl, label: `${terrain.overview.name} · ${terrain.overview.arcSeconds} arcseconds · EGM2008`,
        url: terrain.overview.citationUrl }],
      topology: rasterTopology(WORLD, terrain.info.width, terrain.info.height),
      variables: [{ axes: [], id: "elevation", kind: "scalar", name: "Elevation above EGM2008 geoid", units: "m" }] };
  }

  close(): void { this.lifetime.abort(); }

  probe(request: FieldProbeRequest, signal?: AbortSignal): Promise<FieldProbe> {
    this.check(request, signal);
    return Promise.resolve(this.nearest(request.longitude, request.latitude));
  }

  private nearest(longitude: number, latitude: number): FieldProbe {
    const topology = this.metadata.topology;
    if (topology.kind !== "regular") throw new FieldError("invalid-metadata", "Terrain overview needs a regular geographic grid.");
    const [x, y] = regularCell(topology, longitude, latitude);
    const column = ((Math.round(x) % topology.width) + topology.width) % topology.width;
    const row = Math.min(topology.height - 1, Math.max(0, Math.round(y)));
    const value = this.terrain.heights[row * topology.width + column];
    return { column, row, units: "m", value: Number.isFinite(value) ? value : null };
  }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    this.check(request, signal);
    if (request.kind && request.kind !== "scalar" && request.kind !== "contours") {
      throw new FieldError("unsupported", "Terrain overview fields provide scalar or contour rasters.");
    }
    const bounds = request.bounds ? structuredClone(request.bounds) : structuredClone(WORLD);
    const width = request.width ?? Math.min(this.terrain.info.width, 1024);
    const height = request.height ?? Math.min(this.terrain.info.height, 512);
    if (bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[0] < -180 || bounds[2] > 180
      || bounds[1] < -90 || bounds[3] > 90 || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]
      || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 4_194_304) {
      throw new FieldError("invalid-request", "Terrain fields require ordered geographic bounds and at most 4,194,304 cells.");
    }
    const { longitudes, latitudes } = boundsQuery(bounds, width, height, false);
    const values = new Float32Array(width * height);
    const mask = new Uint8Array(values.length).fill(1);
    let min = Infinity;
    let max = -Infinity;
    for (let index = 0; index < values.length; index++) {
      if (index % 4096 === 0) { signal.throwIfAborted(); await new Promise<void>(resolve => setTimeout(resolve, 0)); }
      const longitude = longitudes[index % width];
      const latitude = latitudes[Math.floor(index / width)];
      values[index] = request.resampling === "nearest"
        ? this.nearest(longitude, latitude).value ?? NaN : this.terrain.elevationAt(longitude, latitude);
      if (!Number.isFinite(values[index])) { values[index] = NaN; mask[index] = 0; continue; }
      min = Math.min(min, values[index]);
      max = Math.max(max, values[index]);
    }
    signal.throwIfAborted();
    const tile = { bounds, generation, height, kind: "scalar" as const, mask, width, values, units: "m",
      min: Number.isFinite(min) ? min : 0, max: Number.isFinite(max) ? max : 0, topology: rasterTopology(bounds, width, height) };
    return request.kind === "contours" || request.contourLevels ? contoursFromRaster(tile, request.contourLevels ?? [], generation) : tile;
  }

  private check(request: FieldReadRequest | FieldProbeRequest, signal?: AbortSignal): void {
    this.lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (request.variableId !== undefined && request.variableId !== "elevation") throw new FieldError("invalid-request", "Unknown terrain field variable.");
    if ("longitude" in request && (!Number.isFinite(request.longitude) || !Number.isFinite(request.latitude)
      || Math.abs(request.longitude) > 180 || Math.abs(request.latitude) > 90)) throw new FieldError("invalid-request", "Invalid terrain inspection location.");
  }
}
