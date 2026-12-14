const littleEndianFloats = (values: number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes;
};
const zarrMetadata = Buffer.from(JSON.stringify({
  zarr_consolidated_format: 1,
  metadata: {
    ".zgroup": { zarr_format: 2 },
    ".zattrs": {},
    "time/.zarray": { chunks: [2], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2], zarr_format: 2 },
    "time/.zattrs": { _ARRAY_DIMENSIONS: ["time"], axis: "T", standard_name: "time", units: "hours since 2000-01-01" },
    "pressure/.zarray": { chunks: [2], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2], zarr_format: 2 },
    "pressure/.zattrs": { _ARRAY_DIMENSIONS: ["pressure"], axis: "Z", positive: "down", standard_name: "air_pressure", units: "hPa" },
    "lat/.zarray": { chunks: [2], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2], zarr_format: 2 },
    "lat/.zattrs": { _ARRAY_DIMENSIONS: ["lat"], axis: "Y", standard_name: "latitude", units: "degrees_north" },
    "lon/.zarray": { chunks: [3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [3], zarr_format: 2 },
    "lon/.zattrs": { _ARRAY_DIMENSIONS: ["lon"], axis: "X", standard_name: "longitude", units: "degrees_east" },
    "air_temperature/.zarray": { chunks: [1, 1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 2, 3], zarr_format: 2 },
    "air_temperature/.zattrs": { _ARRAY_DIMENSIONS: ["time", "pressure", "lat", "lon"], standard_name: "air_temperature", units: "K" },
    "eastward_wind/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "eastward_wind/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "eastward_wind", units: "m s-1" },
    "northward_wind/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "northward_wind/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "northward_wind", units: "m s-1" },
    "eastward_sea_water_velocity/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "eastward_sea_water_velocity/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "eastward_sea_water_velocity", units: "m s-1" },
    "northward_sea_water_velocity/.zarray": { chunks: [1, 2, 3], compressor: null, dtype: "<f4", fill_value: null, filters: null, order: "C", shape: [2, 2, 3], zarr_format: 2 },
    "northward_sea_water_velocity/.zattrs": { _ARRAY_DIMENSIONS: ["time", "lat", "lon"], standard_name: "northward_sea_water_velocity", units: "m s-1" },
  },
}));
export const zarrObjects = new Map<string, Buffer>([
  [".zmetadata", zarrMetadata],
  ["time/0", littleEndianFloats([0, 6])],
  ["pressure/0", littleEndianFloats([1000, 500])],
  ["lat/0", littleEndianFloats([34.5, 35.5])],
  ["lon/0", littleEndianFloats([-120, -40, 0])],
  ["air_temperature/0.0.0.0", littleEndianFloats([280, 281, 282, 283, 284, 285])],
  ["air_temperature/0.1.0.0", littleEndianFloats([270, 271, 272, 273, 274, 275])],
  ["air_temperature/1.0.0.0", littleEndianFloats([286, 287, 288, 289, 290, 291])],
  ["air_temperature/1.1.0.0", littleEndianFloats([276, 277, 278, 279, 280, 281])],
  ["eastward_wind/0.0.0", littleEndianFloats([-8, -8, -8, 12, 12, 12])],
  ["eastward_wind/1.0.0", littleEndianFloats([-9, -9, -9, 13, 13, 13])],
  ["northward_wind/0.0.0", littleEndianFloats([4, 4, 4, -4, -4, -4])],
  ["northward_wind/1.0.0", littleEndianFloats([5, 5, 5, -3, -3, -3])],
  ["eastward_sea_water_velocity/0.0.0", littleEndianFloats([0, 0.2, 0, 0, 1.5, 0])],
  ["eastward_sea_water_velocity/1.0.0", littleEndianFloats([0, 0.3, 0, 0, 1.6, 0])],
  ["northward_sea_water_velocity/0.0.0", littleEndianFloats([0, 0.05, 0, 0, 0.4, 0])],
  ["northward_sea_water_velocity/1.0.0", littleEndianFloats([0, 0.08, 0, 0, 0.5, 0])],
]);

