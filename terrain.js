import { ElevationSources } from "./elevation-sources.js?v=7";
import { fromArrayBuffer } from "./vendor/geotiff.min.js?v=7";
import { ATLANTIC, WORLD, TerrainGrid, atlanticLongitudes, axis, wrapLongitude } from "./terrain-grid.js?v=7";

async function fetchOverview(info, url) {
  const response = await fetch(new URL(info.overviewUrl ?? info.file, url));
  if (!response.ok) throw new Error("The elevation overview could not be loaded.");
  const data = await response.arrayBuffer();
  if (!info.overviewUrl) return data;
  const image = await (await fromArrayBuffer(data)).getImage();
  if (image.getWidth() !== info.width || image.getHeight() !== info.height
    || !image.getBoundingBox().every((value, i) => Math.abs(value - WORLD[i]) < 1e-6)) {
    throw new Error("The elevation overview grid does not match its catalogue.");
  }
  const heights = await image.readRasters({ samples: [0], interleave: true });
  if (!heights.some(value => value < 0) || !heights.some(value => value > 0)) {
    throw new Error("The elevation overview is missing land or seafloor values.");
  }
  return Float32Array.from(heights);
}

export class Terrain extends TerrainGrid {
  static async load(url) {
    const manifest = await fetch(url);
    if (!manifest.ok) throw new Error("The terrain manifest could not be loaded.");
    const info = await manifest.json();
    if (typeof (info.overviewUrl ?? info.file) !== "string") throw new Error("Missing elevation overview.");
    return new Terrain(info, await fetchOverview(info, url), url);
  }

  constructor(info, data, baseUrl, track = (load) => load()) {
    const { width, height, units, horizontalCrs, verticalDatum } = info;
    if (!Number.isInteger(width) || width < 2 || !Number.isInteger(height) || height < 2
      || units !== "m" || horizontalCrs !== "EPSG:4326" || verticalDatum !== "EGM2008"
      || (data instanceof Float32Array ? data.length !== width * height : data.byteLength !== 2 * width * height)) {
      throw new Error("Expected a complete geographic elevation grid in metres relative to EGM2008.");
    }

    let heights = data;
    if (!(data instanceof Float32Array)) {
      const view = new DataView(data);
      heights = Float32Array.from({ length: width * height }, (_, i) => view.getInt16(2 * i, true));
    }
    super(info, heights);
    this.overview = {
      name: info.name, citationUrl: info.citationUrl, surface: info.variant, arcSeconds: 360 * 3600 / width,
    };
    const legacy = info.sourceUrl ? [{ ...this.overview, url: info.sourceUrl, arcSeconds: 60, bounds: WORLD }] : [];
    this.mosaic = new ElevationSources(info.sources ?? legacy, baseUrl, track);
    this.sources = [this.overview, ...this.mosaic.sources];
    // The overview smooths extremes still present in the finer grids.
    let min = this.mosaic.sources.length ? -11000 : 0;
    let max = this.mosaic.sources.length ? 9000 : 0;
    for (const elevation of this.heights) {
      if (!Number.isFinite(elevation)) {
        throw new Error("The elevation overview has invalid values.");
      }
      min = Math.min(min, elevation);
      max = Math.max(max, elevation);
    }
    this.minWaterLevel = 1000 * Math.floor(min / 1000);
    this.maxWaterLevel = 1000 * Math.ceil(max / 1000);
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

  async profile() {
    const spacing = 15;
    const longitudes = Float64Array.from(atlanticLongitudes(spacing / 3600));
    const { heights } = await this.samples(longitudes, [ATLANTIC.latitude], spacing);
    return { longitudes, heights };
  }
}
