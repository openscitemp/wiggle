import type { FieldTopology, ScalarTile, VectorTile } from "./protocols.ts";
import type { Bounds } from "../domain/geo.ts";

export function rasterTopology(bounds: Bounds, width: number, height: number): Extract<FieldTopology, { kind: "regular" }> {
  const [west, south, east, north] = bounds;
  const dx = (east - west) / width;
  const dy = (south - north) / height;
  return { affine: [west + dx / 2, north + dy / 2, dx, dy], crs: "EPSG:4326", height, kind: "regular", width };
}

export function regularCell(topology: Extract<FieldTopology, { kind: "regular" }>, x: number, y: number): [number, number] {
  const [x0, y0, dx, dy] = topology.affine;
  return [(x - x0) / dx, (y - y0) / dy];
}

export function nearestRegularCell(topology: Extract<FieldTopology, { kind: "regular" }>, x: number, y: number): [number, number] {
  const [nativeColumn, row] = regularCell(topology, x, y);
  let column = nativeColumn;
  const periodic = topology.crs === "EPSG:4326" && Math.abs(Math.abs(topology.affine[2] * topology.width) - 360) < 1e-7;
  // Snap only floating-point half-cell ties before choosing the periodic nearest cell.
  const half = Math.round(column - 0.5) + 0.5;
  if (periodic && Math.abs(column - half) <= 8 * Number.EPSILON * Math.max(1, topology.width, Math.abs(column))) column = half;
  const nearest = periodic ? Math.round(((column % topology.width) + topology.width) % topology.width) % topology.width
    : Math.min(topology.width - 1, Math.max(0, Math.round(column)));
  return [nearest, Math.min(topology.height - 1, Math.max(0, Math.round(row)))];
}

export function collocateStaggered(
  u: Float32Array,
  uWidth: number,
  v: Float32Array,
  vWidth: number,
  width: number,
  height: number,
): [east: Float32Array, north: Float32Array] {
  if (u.length !== (width + 1) * height || uWidth !== width + 1
    || v.length !== width * (height + 1) || vWidth !== width) {
    throw new Error("Staggered vector component dimensions do not form one cell-centred grid.");
  }
  const east = new Float32Array(width * height);
  const north = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const index = row * width + column;
      east[index] = ((u[row * uWidth + column] ?? 0) + (u[row * uWidth + column + 1] ?? 0)) / 2;
      north[index] = ((v[row * vWidth + column] ?? 0) + (v[(row + 1) * vWidth + column] ?? 0)) / 2;
    }
  }
  return [east, north];
}

export function rotateGridVectors(east: Float32Array, north: Float32Array, angleRadians: Float32Array): void {
  if (east.length !== north.length || east.length !== angleRadians.length) {
    throw new Error("Vector components and grid angles must have matching lengths.");
  }
  for (let index = 0; index < east.length; index++) {
    const u = east[index] ?? 0;
    const v = north[index] ?? 0;
    const angle = angleRadians[index] ?? 0;
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    east[index] = u * cosine - v * sine;
    north[index] = u * sine + v * cosine;
  }
}

export function vectorAt(tile: VectorTile, longitude: number, latitude: number): [number, number] | undefined {
  if (tile.topology.kind !== "regular") return undefined;
  if (longitude < tile.bounds[0] || longitude > tile.bounds[2] || latitude < tile.bounds[1] || latitude > tile.bounds[3]) return undefined;
  const [column, row] = nearestRegularCell(tile.topology, longitude, latitude);
  if (!Number.isFinite(column) || !Number.isFinite(row)) return undefined;
  const index = row * tile.width + column;
  if (tile.mask[index] !== 1) return undefined;
  return [tile.east[index] ?? 0, tile.north[index] ?? 0];
}

export function scalarAt(tile: ScalarTile, longitude: number, latitude: number): number | undefined {
  if (tile.topology.kind !== "regular") return undefined;
  if (longitude < tile.bounds[0] || longitude > tile.bounds[2] || latitude < tile.bounds[1] || latitude > tile.bounds[3]) return undefined;
  const [column, row] = nearestRegularCell(tile.topology, longitude, latitude);
  if (!Number.isFinite(column) || !Number.isFinite(row)) return undefined;
  const index = row * tile.width + column;
  const value = tile.values[index];
  return tile.mask[index] === 1 && value !== undefined && Number.isFinite(value) ? value : undefined;
}

export function advectVector(
  tile: VectorTile, longitude: number, latitude: number, elapsedSeconds: number,
): [longitude: number, latitude: number] | undefined {
  const vector = vectorAt(tile, longitude, latitude);
  if (!vector) return undefined;
  const units = tile.units?.toLowerCase().replaceAll(" ", "") ?? "m/s";
  const metres = units === "cm/s" || units === "cms-1" ? 0.01
    : units === "kn" || units === "knot" || units === "knots" ? 0.514444 : 1;
  const north = vector[1] * metres * elapsedSeconds;
  const east = vector[0] * metres * elapsedSeconds;
  const nextLatitude = latitude + north / 111_320;
  const longitudeScale = 111_320 * Math.max(0.01, Math.cos(latitude * Math.PI / 180));
  return [longitude + east / longitudeScale, nextLatitude];
}
