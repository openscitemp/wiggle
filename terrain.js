import { axis, bilinear, ElevationSources, WORLD } from "./elevation-sources.js";

export const EARTH_RADIUS_M = 6_371_009;
export const ATLANTIC = Object.freeze({ latitude: 35, west: -83.5, east: -1 });

export function wrapLongitude(longitude) {
  if (longitude >= -180 && longitude < 180) return longitude;
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

export class Terrain {
  static async load(url, track) {
    const manifest = await fetch(url);
    if (!manifest.ok) throw new Error("The terrain manifest could not be loaded.");
    const info = await manifest.json();
    if (typeof info.file !== "string") throw new Error("Missing terrain data file.");

    const data = await fetch(new URL(info.file, url));
    if (!data.ok) throw new Error("The elevation grid could not be loaded.");
    return new Terrain(info, await data.arrayBuffer(), url, track);
  }

  constructor(info, data, baseUrl, track = (load) => load()) {
    const { width, height, units, horizontalCrs, verticalDatum } = info;
    if (!Number.isInteger(width) || width < 2 || !Number.isInteger(height) || height < 2
      || units !== "m" || horizontalCrs !== "EPSG:4326" || verticalDatum !== "EGM2008"
      || data.byteLength !== 2 * width * height) {
      throw new Error("Expected a complete geographic elevation grid in metres relative to EGM2008.");
    }

    this.info = info;
    this.overview = { name: info.name, citationUrl: info.citationUrl, arcSeconds: 360 * 3600 / width };
    const legacy = info.sourceUrl ? [{ ...this.overview, url: info.sourceUrl, arcSeconds: 60, bounds: WORLD }] : [];
    this.mosaic = new ElevationSources(info.sources ?? legacy, baseUrl, track);
    this.sources = [this.overview, ...this.mosaic.sources];
    this.heights = new Float32Array(width * height);
    const input = new DataView(data);
    // The global overview smooths extremes still present in the finer grids.
    let min = this.mosaic.sources.length ? -11000 : 0;
    let max = this.mosaic.sources.length ? 9000 : 0;
    for (let i = 0; i < this.heights.length; i++) {
      const elevation = input.getInt16(2 * i, true);
      this.heights[i] = elevation;
      min = Math.min(min, elevation);
      max = Math.max(max, elevation);
    }
    this.minWaterLevel = 1000 * Math.floor(min / 1000);
    this.maxWaterLevel = 1000 * Math.ceil(max / 1000);
    this.readOverview = (col, row) => this.heights[row * width + (col + width) % width];
  }

  elevationAt(longitude, latitude) {
    const { width, height } = this.info;
    // The overview wraps longitude and extends the outer rows to the poles.
    const x = (wrapLongitude(longitude) + 180) / 360 * width - 0.5;
    const y = Math.min(height - 1, Math.max(0, (90 - latitude) / 180 * height - 0.5));
    return bilinear(this.readOverview, x, y, Math.floor(x) + 1, Math.min(height - 1, Math.floor(y) + 1));
  }

  async samples(longitudes, latitudes, spacing, signal) {
    const { heights, provenance } = await this.mosaic.read(longitudes, latitudes, spacing, signal);
    for (let i = 0; i < heights.length; i++) {
      if (provenance[i]) continue;
      heights[i] = this.elevationAt(longitudes[i % longitudes.length], latitudes[Math.floor(i / longitudes.length)]);
    }
    return { heights, provenance };
  }

  async tile([west, south, east, north], width, height, edges, signal) {
    const spacing = 3600 * Math.max((east - west) / (width - Number(edges)), (north - south) / (height - Number(edges)));
    const { heights } = await this.samples(axis(west, east, width, edges), axis(north, south, height, edges), spacing, signal);
    return heights;
  }

  async inspect(longitude, latitude) {
    const { heights, provenance } = await this.samples([wrapLongitude(longitude)], [latitude], 0);
    return { elevation: heights[0], source: this.sources[provenance[0]] };
  }
}

function atlanticLongitudes(spacing) {
  const first = Math.floor((ATLANTIC.west + 180) / spacing - 0.5) + 1;
  const longitudes = [ATLANTIC.west];
  for (let column = first; (column + 0.5) * spacing - 180 < ATLANTIC.east; column++) {
    longitudes.push((column + 0.5) * spacing - 180);
  }
  longitudes.push(ATLANTIC.east);
  return longitudes;
}

export function sampleAtlantic(terrain) {
  return atlanticLongitudes(360 / terrain.info.width).map((longitude) => ({
    longitude,
    elevation: terrain.elevationAt(longitude, ATLANTIC.latitude),
  }));
}

export async function loadAtlantic(terrain) {
  const spacing = 15;
  const longitudes = atlanticLongitudes(spacing / 3600);
  const { heights } = await terrain.samples(longitudes, [ATLANTIC.latitude], spacing);
  return longitudes.map((longitude, i) => ({ longitude, elevation: heights[i] }));
}
