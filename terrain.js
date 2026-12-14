import { fromGeoTIFF } from "./vendor/rendering.min.js?v=4";

export const EARTH_RADIUS_M = 6_371_009;
export const ATLANTIC = Object.freeze({ latitude: 35, west: -83.5, east: -1 });

export function wrapLongitude(longitude) {
  if (longitude >= -180 && longitude < 180) return longitude;
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

function gridPosition(longitude, latitude, width, height) {
  return [
    (longitude + 180) / 360 * width - 0.5,
    Math.min(height - 1, Math.max(0, (90 - latitude) / 180 * height - 0.5)),
  ];
}

function sampler(width, height, read) {
  return (longitude, latitude) => {
    // Samples are cell-centred. Longitude wraps and the first and last rows extend to the poles.
    const [x, y] = gridPosition(wrapLongitude(longitude), latitude, width, height);
    const col = Math.floor(x);
    const row = Math.floor(y);
    const west = (col + width) % width;
    const east = (west + 1) % width;
    const nextRow = Math.min(row + 1, height - 1);
    const mix = x - col;
    const northWest = read(west, row);
    const southWest = read(west, nextRow);
    const north = northWest + (read(east, row) - northWest) * mix;
    const south = southWest + (read(east, nextRow) - southWest) * mix;
    return north + (south - north) * (y - row);
  };
}

async function openNativeGrid(url) {
  const image = await (await fromGeoTIFF(url)).getImage();
  if (image.getGeoKeys().GeographicTypeGeoKey !== 4326 || !image.pixelIsArea()
    || image.getWidth() < 2 || image.getHeight() < 2
    || !image.getBoundingBox().every((value, i) => Math.abs(value - [-180, -90, 180, 90][i]) < 1e-6)) {
    throw new Error("Expected a global, cell-centred geographic terrain GeoTIFF.");
  }
  return image;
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
    this.elevationAt = sampler(width, height, (col, row) => this.heights[row * width + col]);
  }

  async nativeSampler([west, south, east, north]) {
    this.nativeImage ??= openNativeGrid(this.info.sourceUrl).catch((error) => {
      this.nativeImage = undefined;
      throw error;
    });
    const image = await this.nativeImage;
    const width = image.getWidth();
    const height = image.getHeight();
    const [x0, y0] = gridPosition(west, north, width, height);
    const [x1, y1] = gridPosition(east, south, width, height);
    const top = Math.floor(y0);
    const bottom = Math.min(height, Math.floor(y1) + 2);
    const left = Math.max(0, Math.floor(x0));
    const right = Math.min(width, Math.floor(x1) + 2);
    const noData = image.getGDALNoData();
    const read = async (start, end) => {
      const values = await image.readRasters({ window: [start, top, end, bottom], samples: [0], interleave: true });
      if (values.some(value => !Number.isFinite(value) || value === noData)) {
        throw new Error("The terrain window has missing elevations.");
      }
      return values;
    };
    const [values, firstColumn, lastColumn] = await Promise.all([
      read(left, right),
      x1 >= width - 1 && left > 0 ? read(0, 1) : null,
      x0 < 0 && right < width ? read(width - 1, width) : null,
    ]);
    const elevationAt = sampler(width, height, (col, row) => {
      if (col < left) return firstColumn[row - top];
      if (col >= right) return lastColumn[row - top];
      return values[(row - top) * (right - left) + col - left];
    });
    return { info: { width, resolutionArcMinutes: 21600 / width }, elevationAt };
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
