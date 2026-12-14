export type Bounds = [west: number, south: number, east: number, north: number];

export interface GeoPoint {
  latitude: number;
  longitude: number;
  name?: string;
  type?: "city";
}

export interface GridInfo {
  height: number;
  horizontalCrs: "EPSG:4326";
  units: "m";
  verticalDatum: "EGM2008";
  width: number;
}

export const WORLD: Bounds = [-180, -90, 180, 90];
export const EARTH_RADIUS_M = 6_371_009;
export const ATLANTIC: Readonly<{ east: number; latitude: number; west: number }> = {
  east: -1,
  latitude: 35,
  west: -83.5,
};

export function intersectsBounds(first: Bounds, second: Bounds): boolean {
  return first[0] <= second[2] && first[2] >= second[0]
    && first[1] <= second[3] && first[3] >= second[1];
}

export function splitBoundsAtAntimeridian(west: number, south: number, east: number, north: number): Bounds[] {
  return west <= east
    ? [[west, south, east, north]]
    : [[west, south, 180, north], [-180, south, east, north]];
}

export function wrapLongitude(longitude: number): number {
  if (longitude >= -180 && longitude < 180) return longitude;
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

export function bilinear(
  read: (column: number, row: number) => number,
  x: number,
  y: number,
  east: number,
  south: number,
): number {
  const column = Math.floor(x);
  const row = Math.floor(y);
  const dx = x - column;
  const dy = y - row;
  const mix = (first: number, second: number, amount: number): number =>
    amount === 0 ? first : first + (second - first) * amount;
  return mix(mix(read(column, row), read(east, row), dx),
    mix(read(column, south), read(east, south), dx), dy);
}

export function axis(start: number, end: number, count: number, edges: boolean): number[] {
  if (count === 1) return [(start + end) / 2];
  const step = (end - start) / (edges ? count - 1 : count);
  return Array.from({ length: count }, (_, index) => edges && index === count - 1
    ? end : start + (index + (edges ? 0 : 0.5)) * step);
}

export class TerrainGrid {
  readonly heights: Float32Array;
  readonly info: GridInfo;
  private readonly readOverview: (column: number, row: number) => number;

  constructor(info: GridInfo, heights: Float32Array) {
    if (heights.length !== info.width * info.height) {
      throw new Error("The terrain overview dimensions do not match its catalogue.");
    }
    this.info = info;
    this.heights = heights;
    this.readOverview = (column, row) => {
      const index = row * info.width + (column + info.width) % info.width;
      return this.heights[index] ?? Number.NaN;
    };
  }

  elevationAt(longitude: number, latitude: number): number {
    const { width, height } = this.info;
    const x = (wrapLongitude(longitude) + 180) / 360 * width - 0.5;
    const y = Math.min(height - 1, Math.max(0, (90 - latitude) / 180 * height - 0.5));
    return bilinear(this.readOverview, x, y, Math.floor(x) + 1, Math.min(height - 1, Math.floor(y) + 1));
  }
}

export function atlanticLongitudes(spacing: number): number[] {
  const first = Math.floor((ATLANTIC.west + 180) / spacing - 0.5) + 1;
  const longitudes = [ATLANTIC.west];
  for (let column = first; (column + 0.5) * spacing - 180 < ATLANTIC.east; column++) {
    longitudes.push((column + 0.5) * spacing - 180);
  }
  longitudes.push(ATLANTIC.east);
  return longitudes;
}
