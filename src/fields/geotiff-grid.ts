import type { GeoTIFFImage } from "geotiff";
import proj4 from "proj4";
import { axis, bilinear, type Bounds } from "../domain/geo.ts";
import {
  FieldError, type CoordinateMapper, type FieldSampler, type FieldTopology, type ScalarGrid,
} from "./protocols.ts";

type Project = (point: [number, number]) => [number, number];

function projection(image: GeoTIFFImage): { crs: string; fromGeographic: Project; toGeographic: Project } {
  const keys = image.getGeoKeys() as unknown as { GTModelTypeGeoKey?: unknown; GeographicTypeGeoKey?: unknown; ProjectedCSTypeGeoKey?: unknown } | null;
  const model = keys?.GTModelTypeGeoKey;
  if (model !== undefined && model !== 1 && model !== 2 || model === 2 && keys?.ProjectedCSTypeGeoKey !== undefined) {
    throw new FieldError("invalid-metadata", "GeoTIFF must declare a compatible projected or geographic model.");
  }
  const projected = keys?.GTModelTypeGeoKey === 1 || keys?.ProjectedCSTypeGeoKey !== undefined;
  const code = Number(projected ? keys?.ProjectedCSTypeGeoKey : keys?.GeographicTypeGeoKey);
  if (!Number.isSafeInteger(code)) throw new FieldError("invalid-metadata", "GeoTIFF overlays must declare an EPSG coordinate system.");
  const crs = `EPSG:${code}`;
  if (proj4.defs(crs) === undefined && code >= 32_601 && code <= 32_660) {
    proj4.defs(crs, `+proj=utm +zone=${code - 32_600} +datum=WGS84 +units=m +no_defs`);
  } else if (proj4.defs(crs) === undefined && code >= 32_701 && code <= 32_760) {
    proj4.defs(crs, `+proj=utm +zone=${code - 32_700} +south +datum=WGS84 +units=m +no_defs`);
  }
  const definition = proj4.defs(crs);
  if (definition === undefined) {
    throw new FieldError("invalid-metadata", `GeoTIFF coordinate system ${crs} is not available in the browser projection registry.`);
  }
  if (definition.projName === "geocent" || projected === (definition.projName === "longlat")) {
    throw new FieldError("invalid-metadata", `GeoTIFF model and coordinate system ${crs} are incompatible.`);
  }
  if (code === 4326) return { crs, fromGeographic: point => point, toGeographic: point => point };
  const fromGeographic = proj4("EPSG:4326", crs);
  const toGeographic = proj4(crs, "EPSG:4326");
  return {
    crs,
    fromGeographic: point => fromGeographic.forward<[number, number]>(point),
    toGeographic: point => toGeographic.forward<[number, number]>(point),
  };
}

function transform(image: GeoTIFFImage): [x0: number, xx: number, xy: number, y0: number, yx: number, yy: number] {
  const model = image.getFileDirectory().getValue("ModelTransformation");
  if (model) return [model[3] ?? 0, model[0] ?? 0, model[1] ?? 0, model[7] ?? 0, model[4] ?? 0, model[5] ?? 0];
  const [x0, y0] = image.getOrigin();
  const [xx, yy] = image.getResolution();
  if (![x0, y0, xx, yy].every(Number.isFinite)) throw new FieldError("invalid-metadata", "GeoTIFF affine georeferencing is incomplete.");
  return [x0 ?? 0, xx ?? 0, 0, y0 ?? 0, 0, yy ?? 0];
}

export class GeoTiffCoordinateMapper implements CoordinateMapper {
  readonly bounds: Bounds;
  readonly topology: FieldTopology;
  readonly axisAlignedGeographic: boolean;
  readonly periodicColumns: number;
  private readonly determinant: number;
  private readonly longitudeCenter: number;

  constructor(
    image: GeoTIFFImage,
    private readonly matrix: [x0: number, xx: number, xy: number, y0: number, yx: number, yy: number],
    readonly crs: string,
    private readonly fromGeographic: Project,
    private readonly toGeographic: Project,
    private readonly area = image.pixelIsArea(),
  ) {
    const [x0, xx, xy, y0, yx, yy] = matrix;
    this.determinant = xx * yy - xy * yx;
    if (!Number.isFinite(this.determinant) || Math.abs(this.determinant) < Number.EPSILON) {
      throw new FieldError("invalid-metadata", "GeoTIFF affine transform is singular.");
    }
    const width = image.getWidth();
    const height = image.getHeight();
    this.longitudeCenter = this.sourceAt((width - (area ? 0 : 1)) / 2, (height - (area ? 0 : 1)) / 2)[0];
    const centerX = x0 + (area ? (xx + xy) / 2 : 0);
    const centerY = y0 + (area ? (yx + yy) / 2 : 0);
    this.topology = xy === 0 && yx === 0
      ? { affine: [centerX, centerY, xx, yy], crs, height, kind: "regular", width }
      : { crs, height, kind: "affine", transform: [centerX, xx, xy, centerY, yx, yy], width };
    this.axisAlignedGeographic = crs === "EPSG:4326" && xy === 0 && yx === 0;
    this.periodicColumns = this.axisAlignedGeographic && Math.abs(Math.abs(xx * width) - 360) < 1e-7 ? width
      : this.axisAlignedGeographic && !area && Math.abs(Math.abs(xx * (width - 1)) - 360) < 1e-7 ? width - 1 : 0;
    const edges: [number, number][] = [];
    for (let step = 0; step <= 16; step++) {
      const fraction = step / 16;
      edges.push([width * fraction, 0], [width * fraction, height],
        [0, height * fraction], [width, height * fraction]);
    }
    const half = area ? 0 : 0.5;
    const geographic = edges.map(([column, row]) => this.toGeographic(this.sourceAt(column - half, row - half)))
      .filter(point => point.every(Number.isFinite));
    if (geographic.length === 0) throw new FieldError("invalid-metadata", "GeoTIFF extent cannot be transformed to longitude/latitude.");
    this.bounds = [Math.min(...geographic.map(point => point[0])), Math.min(...geographic.map(point => point[1])),
      Math.max(...geographic.map(point => point[0])), Math.max(...geographic.map(point => point[1]))];
  }

  static create(image: GeoTIFFImage, reference = image): GeoTiffCoordinateMapper {
    const projected = projection(reference);
    const matrix = transform(reference);
    const sx = reference.getWidth() / image.getWidth();
    const sy = reference.getHeight() / image.getHeight();
    if (!reference.pixelIsArea()) {
      matrix[0] += (matrix[1] * (sx - 1) + matrix[2] * (sy - 1)) / 2;
      matrix[3] += (matrix[4] * (sx - 1) + matrix[5] * (sy - 1)) / 2;
    }
    matrix[1] *= sx;
    matrix[4] *= sx;
    matrix[2] *= sy;
    matrix[5] *= sy;
    return new GeoTiffCoordinateMapper(image, matrix, projected.crs,
      projected.fromGeographic, projected.toGeographic, reference.pixelIsArea());
  }

  pixelAt(longitude: number, latitude: number): [number, number] {
    const [nativeX, y] = this.fromGeographic([longitude, latitude]);
    const x = this.crs === "EPSG:4326"
      ? this.longitudeCenter + ((nativeX - this.longitudeCenter + 180) % 360 + 360) % 360 - 180 : nativeX;
    const [x0, xx, xy, y0, yx, yy] = this.matrix;
    const dx = x - x0;
    const dy = y - y0;
    const half = this.area ? 0.5 : 0;
    let column = (dx * yy - dy * xy) / this.determinant - half;
    if (this.periodicColumns) column = (column % this.periodicColumns + this.periodicColumns) % this.periodicColumns;
    return [column, (dy * xx - dx * yx) / this.determinant - half];
  }

  private sourceAt(column: number, row: number): [number, number] {
    const [x0, xx, xy, y0, yx, yy] = this.matrix;
    return [x0 + xx * column + xy * row, y0 + yx * column + yy * row];
  }
}

function validDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
    || width * height > 4_194_304) throw new FieldError("invalid-request", "A GeoTIFF output may contain at most 4,194,304 cells.");
}

function atEdge(value: number, maximum: number): number {
  // Projection roundoff must not mask a cell center on the native grid boundary.
  return Math.abs(value) < 1e-7 ? 0 : Math.abs(value - maximum) < 1e-7 ? maximum : value;
}

function samplePosition(value: number, maximum: number, area: boolean): number {
  if (area && value >= -0.5 - 1e-7 && value <= maximum + 0.5 + 1e-7) return Math.max(0, Math.min(maximum, value));
  return atEdge(value, maximum);
}

export class GeoTiffSampler implements FieldSampler {
  readonly mapper: GeoTiffCoordinateMapper;

  constructor(readonly image: GeoTIFFImage, private readonly zeroIsNoData = false, private readonly reference = image) {
    this.mapper = GeoTiffCoordinateMapper.create(image, reference);
    if (image.getTileWidth() * image.getTileHeight() * image.getBytesPerPixel() > 128 * 1_024 * 1_024) {
      throw new FieldError("size-limit", "A GeoTIFF decoded block exceeds the 128 MB transient block budget.");
    }
  }

  async sampleBounds(
    bounds: Bounds, width: number, height: number, sample: number, signal?: AbortSignal, resampling: "linear" | "nearest" = "linear",
  ): Promise<ScalarGrid> {
    validDimensions(width, height);
    return this.sampleGrid(Float64Array.from(axis(bounds[0], bounds[2], width, false)),
      Float64Array.from(axis(bounds[3], bounds[1], height, false)), sample, signal, resampling);
  }

  async sampleGrid(
    longitudes: Float64Array, latitudes: Float64Array, sample: number, signal?: AbortSignal, resampling: "linear" | "nearest" = "linear",
  ): Promise<ScalarGrid> {
    signal?.throwIfAborted();
    validDimensions(longitudes.length, latitudes.length);
    const width = longitudes.length;
    const height = latitudes.length;
    const separable = this.mapper.axisAlignedGeographic;
    const columns = new Float64Array(separable ? width : width * height);
    const rows = new Float64Array(separable ? height : columns.length);
    const area = this.reference.pixelIsArea();
    const nearest = resampling === "nearest";
    const period = this.mapper.periodicColumns;
    let left = Number.POSITIVE_INFINITY;
    let top = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    if (separable) {
      for (let column = 0; column < width; column++) {
        let value = this.mapper.pixelAt(longitudes[column] ?? 0, 0)[0];
        if (period) value = (value % period + period) % period;
        columns[column] = value;
        left = Math.min(left, value);
        right = Math.max(right, value);
      }
      for (let row = 0; row < height; row++) {
        const value = this.mapper.pixelAt(0, latitudes[row] ?? 0)[1];
        rows[row] = value;
        top = Math.min(top, value);
        bottom = Math.max(bottom, value);
      }
    } else for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const index = row * width + column;
        const point = this.mapper.pixelAt(longitudes[column] ?? 0, latitudes[row] ?? 0);
        columns[index] = point[0];
        rows[index] = point[1];
        if (Number.isFinite(columns[index]) && Number.isFinite(rows[index])) {
          left = Math.min(left, columns[index] ?? left);
          top = Math.min(top, rows[index] ?? top);
          right = Math.max(right, columns[index] ?? right);
          bottom = Math.max(bottom, rows[index] ?? bottom);
        }
      }
    }
    const imageWidth = this.image.getWidth();
    const imageHeight = this.image.getHeight();
    const window = [Math.max(0, Math.floor(left)), Math.max(0, Math.floor(top)),
      Math.min(imageWidth, Math.floor(right) + 2), Math.min(imageHeight, Math.floor(bottom) + 2)];
    const values = new Float32Array(width * height).fill(Number.NaN);
    const mask = new Uint8Array(values.length);
    if (![left, top, right, bottom].every(Number.isFinite)) return { height, mask, values, width };
    if (window[0] >= window[2] || window[1] >= window[3]) return { height, mask, values, width };
    if ((window[2] - window[0]) * (window[3] - window[1]) > 4_194_304) {
      const splitX = width > 1 && (height === 1 || right - left >= bottom - top);
      const middle = Math.floor((splitX ? width : height) / 2);
      for (const [start, end] of [[0, middle], [middle, splitX ? width : height]]) {
        signal?.throwIfAborted();
        const part = await this.sampleGrid(splitX ? longitudes.subarray(start, end) : longitudes,
          splitX ? latitudes : latitudes.subarray(start, end), sample, signal, resampling);
        for (let row = 0; row < part.height; row++) {
          const target = splitX ? row * width + start : (row + start) * width;
          values.set(part.values.subarray(row * part.width, (row + 1) * part.width), target);
          mask.set(part.mask.subarray(row * part.width, (row + 1) * part.width), target);
        }
      }
      return { height, mask, values, width };
    }
    const raster = await this.image.readRasters({ window, samples: [sample], interleave: true, signal });
    if (Array.isArray(raster)) throw new FieldError("decode", "GeoTIFF interleaved raster decode failed.");
    const data = raster;
    const noData = this.reference.getGDALNoData();
    const seam = period === imageWidth && right > imageWidth - 1 && window[0] > 0
      ? await this.image.readRasters({ window: [0, window[1], 1, window[3]], samples: [sample], interleave: true, signal }) : undefined;
    if (Array.isArray(seam)) throw new FieldError("decode", "GeoTIFF seam decode failed.");
    const rowWidth = (window[2] ?? 0) - (window[0] ?? 0);
    const read = (column: number, row: number): number => {
      const samples = column === 0 && seam ? seam : data;
      const value = samples[column === 0 && seam ? row - window[1] : (row - window[1]) * rowWidth + column - window[0]];
      return value === undefined || value === noData || samples instanceof Float32Array && noData !== null && value === Math.fround(noData)
        || this.zeroIsNoData && value === 0 ? Number.NaN : Math.fround(value);
    };
    if (separable) {
      for (let row = 0; row < height; row++) {
        const y = samplePosition(rows[row] ?? -1, imageHeight - 1, area);
        if (y < 0 || y > imageHeight - 1) continue;
        const sourceRow = nearest ? Math.round(y) : Math.floor(y);
        const south = Math.min(imageHeight - 1, sourceRow + 1);
        const ry = nearest ? 0 : y - sourceRow;
        for (let column = 0; column < width; column++) {
          const x = period ? columns[column] : samplePosition(columns[column] ?? -1, imageWidth - 1, area);
          if (x < 0 || (!period && x > imageWidth - 1)) continue;
          const sourceColumn = nearest ? Math.round(x) % (period || imageWidth) : Math.floor(x);
          const east = period && sourceColumn + 1 === imageWidth ? 0 : Math.min(imageWidth - 1, sourceColumn + 1);
          const rx = nearest ? 0 : x - sourceColumn;
          const northwest = read(sourceColumn, sourceRow);
          const northeast = rx === 0 ? northwest : read(east, sourceRow);
          const north = rx === 0 ? northwest : northwest + (northeast - northwest) * rx;
          let value = north;
          if (ry !== 0) {
            const southwest = read(sourceColumn, south);
            const southeast = rx === 0 ? southwest : read(east, south);
            value += ((rx === 0 ? southwest : southwest + (southeast - southwest) * rx) - north) * ry;
          }
          if (!Number.isFinite(value)) continue;
          const index = row * width + column;
          values[index] = value;
          mask[index] = 1;
        }
      }
      signal?.throwIfAborted();
      return { height, mask, values, width };
    }
    for (let index = 0; index < values.length; index++) {
      const x = samplePosition(columns[index] ?? -1, imageWidth - 1, area);
      const y = samplePosition(rows[index] ?? -1, imageHeight - 1, area);
      if (!Number.isFinite(x) || !Number.isFinite(y)
        || x < 0 || y < 0 || x > imageWidth - 1 || y > imageHeight - 1) continue;
      const value = nearest ? read(Math.round(x), Math.round(y)) : bilinear(read, x, y, Math.min(imageWidth - 1, Math.floor(x) + 1),
        Math.min(imageHeight - 1, Math.floor(y) + 1));
      if (!Number.isFinite(value)) continue;
      values[index] = value;
      mask[index] = 1;
    }
    signal?.throwIfAborted();
    return { height, mask, values, width };
  }

}
