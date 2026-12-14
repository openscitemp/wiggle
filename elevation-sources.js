import { fromUrl } from "./vendor/geotiff.min.js?v=7";
import { bilinear } from "./terrain-grid.js?v=7";

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function tiles(source, longitudes, latitudes, coverage) {
  if (!source.degreesPerTile) return [source];
  const step = source.degreesPerTile;
  const west = (lon) => clamp(Math.floor(lon / step) * step, -180, 180 - step);
  const south = (lat) => clamp(Math.floor(lat / step) * step, -90, 90 - step);
  const matches = [];
  for (let x = west(longitudes[0]); x <= west(longitudes.at(-1)); x += step) {
    for (let y = south(latitudes.at(-1)); y <= south(latitudes[0]); y += step) {
      const index = (y + 90) * 360 + x + 180;
      if (coverage && !(coverage[index >> 3] & (1 << (index % 8)))) continue;
      const north = y + step;
      const latitude = source.tileLatitude === "south" ? y : north;
      const row = `${latitude < 0 ? "S" : "N"}${String(Math.abs(latitude)).padStart(2, "0")}`;
      const col = `${x < 0 ? "W" : "E"}${String(Math.abs(x)).padStart(3, "0")}`;
      const url = source.url.replace("{tile}", row + col).replace("{lat}", row).replace("{lon}", col);
      matches.push({ url, bounds: [x, y, x + step, north] });
    }
  }
  return matches;
}

async function openImage(url) {
  const image = await (await fromUrl(url, { cacheSize: 32 })).getImage();
  const keys = image.getGeoKeys();
  const [dx, dy] = image.getResolution();
  if (keys.GeographicTypeGeoKey !== 4326 || (keys.VerticalCSTypeGeoKey && keys.VerticalCSTypeGeoKey !== 3855)
    || !(dx > 0 && dy < 0)) {
    throw new Error("Expected a north-up geographic terrain grid in EGM2008.");
  }
  return image;
}

async function readWindow(image, [west, south, east, north], signal, zeroIsOcean) {
  const [originX, originY] = image.getOrigin();
  const [dx, dy] = image.getResolution();
  const width = image.getWidth();
  const height = image.getHeight();
  const half = image.pixelIsArea() ? 0.5 : 0;
  const xAt = (lon) => clamp((lon - originX) / dx - half, 0, width - 1);
  const yAt = (lat) => clamp((lat - originY) / dy - half, 0, height - 1);
  const left = Math.floor(xAt(west));
  const top = Math.floor(yAt(north));
  const right = Math.min(width, Math.floor(xAt(east)) + 2);
  const bottom = Math.min(height, Math.floor(yAt(south)) + 2);
  const data = await image.readRasters({
    window: [left, top, right, bottom], samples: [0], interleave: true, signal,
  });
  const nodata = image.getGDALNoData();
  const read = (col, row) => {
    const cell = data[(row - top) * (right - left) + col - left];
    return cell === nodata || (zeroIsOcean && cell === 0) ? NaN : cell;
  };
  const extent = image.getBoundingBox();
  return (longitude, latitude) => {
    if (longitude < extent[0] - 1e-9 || longitude > extent[2] + 1e-9
      || latitude < extent[1] - 1e-9 || latitude > extent[3] + 1e-9) return NaN;
    const x = xAt(longitude);
    const y = yAt(latitude);
    return bilinear(read, x, y, Math.min(width - 1, Math.floor(x) + 1), Math.min(height - 1, Math.floor(y) + 1));
  };
}

export class ElevationSources {
  constructor(sources, baseUrl, track) {
    if (sources.length > 255 || sources.some(({ url, arcSeconds, bounds, degreesPerTile, coverage }) =>
      typeof url !== "string" || !Number.isFinite(arcSeconds) || arcSeconds <= 0
      || (coverage && (degreesPerTile !== 1 || typeof coverage !== "string"))
      || (degreesPerTile
        ? !Number.isInteger(degreesPerTile) || degreesPerTile <= 0 || 180 % degreesPerTile !== 0
        : bounds?.length !== 4 || !bounds.every(Number.isFinite)))) {
      throw new Error("Invalid terrain source coverage or resolution.");
    }
    this.sources = sources.toSorted((a, b) => a.arcSeconds - b.arcSeconds);
    this.baseUrl = baseUrl;
    this.track = track;
    this.images = new Map();
    this.coverage = new Map();
  }

  coverageFor(source) {
    if (!source.coverage) return null;
    const url = new URL(source.coverage, this.baseUrl).href;
    if (!this.coverage.has(url)) {
      this.coverage.set(url, this.track(async () => {
        const response = await fetch(url);
        if (!response.ok) return null;
        const data = new Uint8Array(await response.arrayBuffer());
        return data.length === 8100 ? data : null;
      }).catch(() => null));
    }
    return this.coverage.get(url);
  }

  async window(url, bounds, signal, zeroIsOcean) {
    const href = new URL(url, this.baseUrl).href;
    let image = this.images.get(href);
    this.images.delete(href);
    image ??= openImage(href).catch((error) => {
      this.images.delete(href);
      throw error;
    });
    this.images.set(href, image);
    if (this.images.size > 24) this.images.delete(this.images.keys().next().value);
    try {
      return await readWindow(await image, bounds, signal, zeroIsOcean);
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    }
  }

  async read(longitudes, latitudes, spacing, signal) {
    const width = longitudes.length;
    const heights = new Float32Array(width * latitudes.length).fill(NaN);
    const provenance = new Uint8Array(heights.length);
    let missing = heights.length;
    for (const [id, source] of this.sources.entries()) {
      if (spacing > 2 * source.arcSeconds) continue;
      const coverage = await this.coverageFor(source);
      const windows = [];
      for (const { url, bounds: [west, south, east, north] } of tiles(source, longitudes, latitudes, coverage)) {
        const left = longitudes.findIndex(lon => lon >= west);
        const right = longitudes.findLastIndex(lon => lon <= east);
        const top = latitudes.findIndex(lat => lat <= north);
        const bottom = latitudes.findLastIndex(lat => lat >= south);
        if (left < 0 || top < 0 || left > right || top > bottom) continue;
        const needsData = latitudes.slice(top, bottom + 1).some((_, row) => {
          const offset = (top + row) * width;
          return heights.subarray(offset + left, offset + right + 1).some(Number.isNaN);
        });
        if (!needsData) continue;
        const extent = [longitudes[left], latitudes[bottom], longitudes[right], latitudes[top]];
        windows.push({ left, right, top, bottom,
          sampler: this.track(() => this.window(url, extent, signal, source.zeroIsOcean)) });
      }
      const samplers = await Promise.all(windows.map(({ sampler }) => sampler));
      for (const [index, { left, right, top, bottom }] of windows.entries()) {
        const elevationAt = samplers[index];
        if (!elevationAt) continue;
        for (let y = top; y <= bottom; y++) {
          for (let x = left; x <= right; x++) {
            const i = y * width + x;
            if (Number.isFinite(heights[i])) continue;
            const value = elevationAt(longitudes[x], latitudes[y]);
            if (!Number.isFinite(value)) continue;
            heights[i] = value;
            provenance[i] = id + 1;
            missing--;
          }
        }
      }
      if (missing === 0) break;
    }
    return { heights, provenance };
  }
}
