export const WORLD = [-180, -90, 180, 90];
export const EARTH_RADIUS_M = 6_371_009;
export const ATLANTIC = Object.freeze({ latitude: 35, west: -83.5, east: -1 });

export function wrapLongitude(longitude) {
  if (longitude >= -180 && longitude < 180) return longitude;
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

export function bilinear(read, x, y, east, south) {
  const col = Math.floor(x);
  const row = Math.floor(y);
  const dx = x - col;
  const dy = y - row;
  const mix = (a, b, amount) => amount === 0 ? a : a + (b - a) * amount;
  return mix(mix(read(col, row), read(east, row), dx),
    mix(read(col, south), read(east, south), dx), dy);
}

export function axis(start, end, count, edges) {
  if (count === 1) return [(start + end) / 2];
  const step = (end - start) / (edges ? count - 1 : count);
  return Array.from({ length: count }, (_, i) => edges && i === count - 1
    ? end : start + (i + (edges ? 0 : 0.5)) * step);
}

export class TerrainGrid {
  constructor(info, heights) {
    this.info = info;
    this.heights = heights;
    const { width } = info;
    this.readOverview = (col, row) => this.heights[row * width + (col + width) % width];
  }

  elevationAt(longitude, latitude) {
    const { width, height } = this.info;
    // The overview wraps longitude and extends the outer rows to the poles.
    const x = (wrapLongitude(longitude) + 180) / 360 * width - 0.5;
    const y = Math.min(height - 1, Math.max(0, (90 - latitude) / 180 * height - 0.5));
    return bilinear(this.readOverview, x, y, Math.floor(x) + 1, Math.min(height - 1, Math.floor(y) + 1));
  }
}

export function atlanticLongitudes(spacing) {
  const first = Math.floor((ATLANTIC.west + 180) / spacing - 0.5) + 1;
  const longitudes = [ATLANTIC.west];
  for (let column = first; (column + 0.5) * spacing - 180 < ATLANTIC.east; column++) {
    longitudes.push((column + 0.5) * spacing - 180);
  }
  longitudes.push(ATLANTIC.east);
  return longitudes;
}
