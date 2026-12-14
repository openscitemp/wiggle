import { Binary, Bounds as CopcBounds, Copc, Key, Las, type Getter } from "copc";
import proj4 from "proj4";
import type { Bounds } from "../domain/geo.ts";
import { FieldError, type FieldBatch, type FieldDataset, type FieldMetadata, type FieldReadRequest } from "./protocols.ts";
import type { ByteSource } from "./sources.ts";

type Project = (point: [number, number]) => [number, number];

function projectors(wkt: string | undefined): { fromGeographic: Project; toGeographic: Project } {
  if (!wkt) throw new FieldError("invalid-metadata", "Point clouds must carry a LAS 1.4 WKT coordinate system.");
  try {
    const toGeographic = proj4(wkt, "EPSG:4326");
    const fromGeographic = proj4("EPSG:4326", wkt);
    return {
      fromGeographic: point => fromGeographic.forward<[number, number]>(point),
      toGeographic: point => toGeographic.forward<[number, number]>(point),
    };
  } catch (error) {
    throw new FieldError("invalid-metadata", `Point-cloud coordinate system is unsupported: ${String(error)}`);
  }
}

function sourceBounds(bounds: Bounds | undefined, fromGeographic: Project): [number, number, number, number] | undefined {
  if (!bounds) return undefined;
  const [west, south, east, north] = bounds;
  const corners = [fromGeographic([west, south]), fromGeographic([west, north]),
    fromGeographic([east, south]), fromGeographic([east, north])];
  return [Math.min(...corners.map(point => point[0])), Math.min(...corners.map(point => point[1])),
    Math.max(...corners.map(point => point[0])), Math.max(...corners.map(point => point[1]))];
}

function intersects(first: readonly [number, number, number, number], second: readonly [number, number, number, number]): boolean {
  return first[0] <= second[2] && first[2] >= second[0] && first[1] <= second[3] && first[3] >= second[1];
}

function maxPoints(request: FieldReadRequest): number {
  const requested = (request.width ?? 1000) * (request.height ?? 500);
  if (!Number.isSafeInteger(requested) || requested < 1) throw new FieldError("invalid-request", "Point budget must be positive.");
  return Math.min(1_000_000, requested);
}

function metadata(name: string, format: "las" | "laz" | "copc", wkt: string, pointCount: number): FieldMetadata {
  return {
    defaultKind: "points",
    format, id: name, name, provenance: [{ id: name, label: name }], topology: { crs: wkt, kind: "points" },
    variables: [{ axes: [{ length: pointCount, name: "point", role: "other" }], id: "elevation", kind: "scalar", name: "Elevation" },
      { axes: [{ length: pointCount, name: "point", role: "other" }], id: "intensity", kind: "scalar", name: "Intensity" }],
  };
}

function pointsFromView(
  view: ReturnType<typeof Las.View.create>, request: FieldReadRequest, generation: number, toGeographic: Project,
  positions: number[] = [], values: number[] = [],
): FieldBatch {
  const x = view.getter("X");
  const y = view.getter("Y");
  const z = view.getter("Z");
  const value = request.variableId === "intensity" && "Intensity" in view.dimensions ? view.getter("Intensity") : z;
  const bounds = request.bounds;
  const limit = maxPoints(request);
  const stride = Math.max(1, Math.ceil(view.pointCount / Math.max(1, limit - positions.length / 3)));
  for (let index = 0; index < view.pointCount && positions.length / 3 < limit; index += stride) {
    const [longitude, latitude] = toGeographic([x(index), y(index)]);
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)
      || bounds && (longitude < bounds[0] || longitude > bounds[2] || latitude < bounds[1] || latitude > bounds[3])) continue;
    positions.push(longitude, latitude, z(index));
    values.push(value(index));
  }
  return { generation, kind: "points", positions: Float32Array.from(positions), values: Float32Array.from(values) };
}

export class LasDataset implements FieldDataset {
  readonly metadata: FieldMetadata;

  private constructor(
    private readonly view: ReturnType<typeof Las.View.create>, name: string, format: "las" | "laz", wkt: string,
    private readonly toGeographic: Project,
  ) {
    this.metadata = metadata(name, format, wkt, view.pointCount);
  }

  static async open(source: ByteSource, format: "las" | "laz", signal?: AbortSignal): Promise<LasDataset> {
    const file = await source.readAll(signal);
    signal?.throwIfAborted();
    try {
      const header = Las.Header.parse(file);
      if (header.pointCount * header.pointDataRecordLength > 256 * 1_024 * 1_024) {
        throw new FieldError("size-limit", "Decompressed point data may not exceed 256 MB.");
      }
      const get: Getter = (begin, end) => Promise.resolve(file.slice(begin, Math.min(end, file.length)));
      const vlrs = await Las.Vlr.walk(get, header);
      const wktRecord = Las.Vlr.find(vlrs, "LASF_Projection", 2112);
      const wkt = wktRecord ? Binary.toCString(await Las.Vlr.fetch(get, wktRecord)) : undefined;
      const extraRecord = Las.Vlr.find(vlrs, "LASF_Spec", 4);
      const extraBytes = extraRecord ? Las.ExtraBytes.parse(await Las.Vlr.fetch(get, extraRecord)) : [];
      const points = format === "laz" ? await Las.PointData.decompressFile(file)
        : file.slice(header.pointDataOffset, header.pointDataOffset + header.pointCount * header.pointDataRecordLength);
      signal?.throwIfAborted();
      return new LasDataset(Las.View.create(points, header, extraBytes), source.name, format, wkt ?? "", projectors(wkt).toGeographic);
    } catch (error) {
      if (error instanceof FieldError) throw error;
      throw new FieldError("decode", `${format.toUpperCase()} could not be decoded: ${String(error)}`);
    }
  }

  close(): void { /* Typed-array storage is released with this dataset. */ }

  read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    if (request.kind !== undefined && request.kind !== "points") {
      return Promise.reject(new FieldError("invalid-request", "LAS and LAZ sources produce point batches."));
    }
    return Promise.resolve(pointsFromView(this.view, request, generation, this.toGeographic));
  }
}

export class CopcDataset implements FieldDataset {
  readonly metadata: FieldMetadata;

  private constructor(
    private readonly source: ByteSource, private readonly copc: Awaited<ReturnType<typeof Copc.create>>,
    private readonly fromGeographic: Project, private readonly toGeographic: Project,
  ) {
    this.metadata = metadata(source.name, "copc", copc.wkt ?? "", copc.header.pointCount);
  }

  static async open(source: ByteSource): Promise<CopcDataset> {
    const get: Getter = (begin, end) => source.read(begin, Math.max(0, Math.min(end, source.size) - begin));
    try {
      const copc = await Copc.create(get);
      const projection = projectors(copc.wkt);
      return new CopcDataset(source, copc, projection.fromGeographic, projection.toGeographic);
    } catch (error) {
      if (error instanceof FieldError) throw error;
      throw new FieldError("decode", `COPC could not be opened: ${String(error)}`);
    }
  }

  close(): void { /* COPC holds only its ranged source and metadata. */ }

  async read(request: FieldReadRequest, generation: number, signal?: AbortSignal): Promise<FieldBatch> {
    signal?.throwIfAborted();
    if (request.kind !== undefined && request.kind !== "points") {
      throw new FieldError("invalid-request", "COPC sources produce point batches.");
    }
    const get: Getter = (begin, end) => this.source.read(begin, Math.max(0, Math.min(end, this.source.size) - begin), signal);
    const requested = sourceBounds(request.bounds, this.fromGeographic);
    const pages = [this.copc.info.rootHierarchyPage];
    const nodes: [string, { pointCount: number; pointDataLength: number; pointDataOffset: number }][] = [];
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      if (pageIndex > 1024) throw new FieldError("decode", "COPC hierarchy exceeds the browser traversal limit.");
      const page = pages[pageIndex];
      if (!page) continue;
      const subtree = await Copc.loadHierarchyPage(get, page);
      for (const [key, node] of Object.entries(subtree.nodes)) {
        if (!node || node.pointCount === 0) continue;
        const cube = CopcBounds.stepTo(this.copc.info.cube, Key.create(key));
        if (!requested || intersects([cube[0], cube[1], cube[3], cube[4]], requested)) nodes.push([key, node]);
      }
      for (const [key, child] of Object.entries(subtree.pages)) {
        if (!child) continue;
        const cube = CopcBounds.stepTo(this.copc.info.cube, Key.create(key));
        if (!requested || intersects([cube[0], cube[1], cube[3], cube[4]], requested)) pages.push(child);
      }
    }
    nodes.sort(([first], [second]) => Key.create(first)[0] - Key.create(second)[0]);
    const positions: number[] = [];
    const values: number[] = [];
    for (const [, node] of nodes) {
      if (positions.length / 3 >= maxPoints(request)) break;
      signal?.throwIfAborted();
      const view = await Copc.loadPointDataView(get, this.copc, node, { include: ["X", "Y", "Z", "Intensity"] });
      pointsFromView(view, request, generation, this.toGeographic, positions, values);
    }
    return { generation, kind: "points", positions: Float32Array.from(positions), values: Float32Array.from(values) };
  }
}
