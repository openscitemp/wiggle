export const EARTH_RADIUS_M = 6_371_009;
export const ATLANTIC = Object.freeze({ latitude: 35, west: -83.5, east: -1 });

export function wrapLongitude(longitude) {
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

export class Terrain {
  static async load(url) {
    const manifest = await fetch(url);
    if (!manifest.ok) throw new Error("The terrain manifest could not be loaded.");
    const info = await manifest.json();
    if (typeof info.file !== "string") throw new Error("Missing terrain data file.");

    const data = await fetch(new URL(info.file, url));
    if (!data.ok) throw new Error("The elevation grid could not be loaded.");
    return new Terrain(info, await data.arrayBuffer());
  }

  constructor(info, data) {
    const { width, height, units, horizontalCrs, verticalDatum } = info;
    if (!Number.isInteger(width) || width < 2 || !Number.isInteger(height) || height < 2
      || units !== "m" || horizontalCrs !== "EPSG:4326" || verticalDatum !== "EGM2008"
      || data.byteLength !== 2 * width * height) {
      throw new Error("Expected a complete geographic elevation grid in metres relative to EGM2008.");
    }

    this.info = info;
    this.heights = new Float32Array(width * height);
    const input = new DataView(data);
    let min = 0;
    let max = 0;
    for (let i = 0; i < this.heights.length; i++) {
      const elevation = input.getInt16(2 * i, true);
      this.heights[i] = elevation;
      min = Math.min(min, elevation);
      max = Math.max(max, elevation);
    }
    this.minWaterLevel = 1000 * Math.floor(min / 1000);
    this.maxWaterLevel = 1000 * Math.ceil(max / 1000);
  }

  elevationAt(longitude, latitude) {
    const { width, height } = this.info;
    // Samples are cell-centred. Longitude wraps and the first and last rows extend to the poles.
    const x = (wrapLongitude(longitude) + 180) / 360 * width - 0.5;
    const y = Math.min(height - 1, Math.max(0, (90 - latitude) / 180 * height - 0.5));
    const col = Math.floor(x);
    const row = Math.floor(y);
    const west = (col + width) % width;
    const east = (west + 1) % width;
    const nextRow = Math.min(row + 1, height - 1);
    const mix = x - col;
    const northWest = this.heights[row * width + west];
    const southWest = this.heights[nextRow * width + west];
    const north = northWest + (this.heights[row * width + east] - northWest) * mix;
    const south = southWest + (this.heights[nextRow * width + east] - southWest) * mix;
    return north + (south - north) * (y - row);
  }
}

export function sampleAtlantic(terrain) {
  const spacing = 360 / terrain.info.width;
  const first = Math.floor((ATLANTIC.west + 180) / spacing - 0.5) + 1;
  const longitudes = [ATLANTIC.west];
  for (let column = first; (column + 0.5) * spacing - 180 < ATLANTIC.east; column++) {
    longitudes.push((column + 0.5) * spacing - 180);
  }
  longitudes.push(ATLANTIC.east);
  return longitudes.map((longitude) => ({
    longitude,
    elevation: terrain.elevationAt(longitude, ATLANTIC.latitude),
  }));
}
