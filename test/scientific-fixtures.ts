interface Variable {
  attributes?: Readonly<Record<string, string>>;
  dimensions: readonly string[];
  name: string;
  values: readonly number[];
}

export function pddForcingFixture(): Buffer {
  const temperatures = [-10, -5, 0, 5, 10, 15, 20, 15, 10, 5, 0, -5];
  return netcdfFixture({ time: 12, lat: 2, lon: 2 }, [
    { name: "time", dimensions: ["time"], attributes: { axis: "T", calendar: "gregorian", units: "days since 2026-01-01" },
      values: temperatures.map((_, index) => (Date.UTC(2026, index, 1) - Date.UTC(2026, 0, 1)) / 86_400_000) },
    { name: "lat", dimensions: ["lat"], attributes: { axis: "Y", units: "degrees_north" }, values: [50, 51] },
    { name: "lon", dimensions: ["lon"], attributes: { axis: "X", units: "degrees_east" }, values: [0, 1] },
    { name: "temperature", dimensions: ["time", "lat", "lon"], attributes: { units: "C" }, values: temperatures.flatMap(value => Array<number>(4).fill(value)) },
    { name: "precipitation", dimensions: ["time", "lat", "lon"], attributes: { units: "mm/day" }, values: Array<number>(48).fill(2) },
    { name: "elevation", dimensions: ["lat", "lon"], attributes: { units: "m" }, values: [0, 0, 0, 0] },
    { name: "reference_elevation", dimensions: ["lat", "lon"], attributes: { units: "m" }, values: [0, 0, 0, 0] },
    { name: "land_fraction", dimensions: ["lat", "lon"], attributes: { units: "1" }, values: [1, 0, 1, 1] },
  ]);
}

export function scenarioConstantsFixture(): Buffer {
  const latitudes = [-90, 0, 90];
  const longitudes = [-180, -90, 0, 90, 180];
  return netcdfFixture({ time: 1, lat: 3, lon: 5 }, [
    { name: "time", dimensions: ["time"], attributes: { axis: "T", calendar: "gregorian", units: "days since 2015-01-01" }, values: [0] },
    { name: "lat", dimensions: ["lat"], attributes: { axis: "Y", units: "degrees_north" }, values: latitudes },
    { name: "lon", dimensions: ["lon"], attributes: { axis: "X", units: "degrees_east" }, values: longitudes },
    { name: "PHIS", dimensions: ["time", "lat", "lon"], attributes: { units: "m+2 s-2" }, values: Array<number>(15).fill(0) },
    { name: "FRLAND", dimensions: ["time", "lat", "lon"], attributes: { units: "1" }, values: latitudes.flatMap(() => longitudes.map(value => value >= 0 && value < 180 ? 1 : 0)) },
  ]);
}

export function scenarioForcingFixture(precipitation: number | readonly [number, number] = 10): Buffer {
  return netcdfFixture({ time: 2, lat: 2, lon: 2 }, [
    { name: "time", dimensions: ["time"], attributes: { axis: "T", units: "hours since 2026-01-01" }, values: [0, 24] },
    { name: "lat", dimensions: ["lat"], attributes: { axis: "Y", units: "degrees_north" }, values: [50, 51] },
    { name: "lon", dimensions: ["lon"], attributes: { axis: "X", units: "degrees_east" }, values: [0, 1] },
    { name: "temperature", dimensions: ["time", "lat", "lon"], attributes: { units: "C" }, values: Array<number>(8).fill(-10) },
    { name: "precipitation", dimensions: ["time", "lat", "lon"], attributes: { units: "mm/day" },
      values: Array.from({ length: 8 }, (_, index) => typeof precipitation === "number" ? precipitation : precipitation[index < 4 ? 0 : 1]) },
    { name: "elevation", dimensions: ["lat", "lon"], attributes: { units: "m" }, values: [0, 0, 0, 0] },
    { name: "pressure", dimensions: ["lat", "lon"], attributes: { units: "hPa" }, values: Array<number>(4).fill(1013.25) },
    { name: "land_mask", dimensions: ["lat", "lon"], attributes: { units: "1" }, values: [1, 0, 1, 1] },
  ]);
}

function floats(values: readonly number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatBE(value, index * 4));
  return bytes;
}

export function netcdfFixture(dimensions: Readonly<Record<string, number>>, variables: readonly Variable[]): Buffer {
  const dimensionEntries = Object.entries(dimensions);
  const data = variables.map(variable => {
    const length = variable.dimensions.reduce((product, dimension) => product * (dimensions[dimension] ?? 0), 1);
    if (variable.values.length !== length) throw new Error(`${variable.name} has ${variable.values.length} values, expected ${length}.`);
    return floats(variable.values);
  });
  const header = (begins: readonly number[]): Buffer => {
    const bytes: number[] = [];
    const u32 = (value: number): void => {
      bytes.push(value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255);
    };
    const name = (value: string): void => {
      const encoded = Buffer.from(value);
      u32(encoded.length);
      bytes.push(...encoded);
      while (bytes.length % 4) bytes.push(0);
    };
    const absent = (): void => { u32(0); u32(0); };
    const attributes = (entries: readonly [string, string][]): void => {
      if (entries.length === 0) return absent();
      u32(12);
      u32(entries.length);
      for (const [key, value] of entries) {
        name(key);
        u32(2);
        const encoded = Buffer.from(value);
        u32(encoded.length);
        bytes.push(...encoded);
        while (bytes.length % 4) bytes.push(0);
      }
    };
    bytes.push(0x43, 0x44, 0x46, 1);
    u32(0);
    u32(10);
    u32(dimensionEntries.length);
    for (const [dimension, length] of dimensionEntries) { name(dimension); u32(length); }
    absent();
    u32(11);
    u32(variables.length);
    variables.forEach((variable, index) => {
      name(variable.name);
      u32(variable.dimensions.length);
      variable.dimensions.forEach(dimension => u32(dimensionEntries.findIndex(([candidate]) => candidate === dimension)));
      attributes(Object.entries(variable.attributes ?? {}));
      u32(5);
      u32(data[index]?.length ?? 0);
      u32(begins[index] ?? 0);
    });
    return Buffer.from(bytes);
  };
  let offset = header([]).length;
  const begins = data.map(buffer => {
    const begin = offset;
    offset += buffer.length;
    return begin;
  });
  return Buffer.concat([header(begins), ...data]);
}

export function atmosphereOceanFixture(): Buffer {
  const time = [0, 6];
  const pressure = [1000, 700, 300];
  const depth = [0, 500];
  const height = [0, 5000];
  const lat = Array.from({ length: 19 }, (_, index) => -90 + index * 10);
  const lon = Array.from({ length: 36 }, (_, index) => -175 + index * 10);
  const atmospheric = (value: (t: number, p: number, latitude: number, longitude: number) => number): number[] =>
    time.flatMap((_, t) => pressure.flatMap((_, p) => lat.flatMap(latitude => lon.map(longitude => value(t, p, latitude, longitude)))));
  const ocean = (value: (t: number, z: number, latitude: number, longitude: number) => number): number[] =>
    time.flatMap((_, t) => depth.flatMap((_, z) => lat.flatMap(latitude => lon.map(longitude => value(t, z, latitude, longitude)))));
  const elevated = (value: (t: number, z: number, latitude: number, longitude: number) => number): number[] =>
    time.flatMap((_, t) => height.flatMap((_, z) => lat.flatMap(latitude => lon.map(longitude => value(t, z, latitude, longitude)))));
  const jet = (t: number, z: number, latitude: number, longitude: number): number => {
    const center = 31 + 0.16 * (longitude + 80) + t;
    const latitudeShape = Math.exp(-(((latitude - center) / 7) ** 2));
    const longitudeShape = Math.exp(-(((longitude + 55) / 32) ** 4));
    return 1.8 * latitudeShape * longitudeShape * (z === 0 ? 1 : 0.35);
  };
  return netcdfFixture({ time: 2, pressure: 3, depth: 2, height: 2, lat: 19, lon: 36 }, [
    { name: "time", dimensions: ["time"], values: time, attributes: { axis: "T", calendar: "standard", standard_name: "time", units: "hours since 2000-01-01" } },
    { name: "pressure", dimensions: ["pressure"], values: pressure, attributes: { axis: "Z", positive: "down", standard_name: "air_pressure", units: "hPa" } },
    { name: "depth", dimensions: ["depth"], values: depth, attributes: { axis: "Z", positive: "down", standard_name: "depth", units: "m" } },
    { name: "height", dimensions: ["height"], values: height, attributes: { axis: "Z", positive: "up", standard_name: "height", units: "m" } },
    { name: "lat", dimensions: ["lat"], values: lat, attributes: { axis: "Y", standard_name: "latitude", units: "degrees_north" } },
    { name: "lon", dimensions: ["lon"], values: lon, attributes: { axis: "X", standard_name: "longitude", units: "degrees_east" } },
    {
      name: "air_temperature", dimensions: ["time", "pressure", "lat", "lon"],
      attributes: { standard_name: "air_temperature", units: "K" },
      values: atmospheric((t, p, latitude, longitude) => 289 - Math.abs(latitude) * 0.55 - p * 7
        + t * 1.5 + 2 * Math.cos(longitude * Math.PI / 180)),
    },
    {
      name: "eastward_wind", dimensions: ["time", "pressure", "lat", "lon"],
      attributes: { standard_name: "eastward_wind", units: "m s-1" },
      values: atmospheric((t, p, latitude) => {
        const strength = p === 2 ? 0.5 : p === 1 ? 0.75 : 1;
        return strength * (Math.abs(latitude) < 30 ? -8 : Math.abs(latitude) < 65 ? 14 : 3) * (1 + t * 0.08);
      }),
    },
    {
      name: "northward_wind", dimensions: ["time", "pressure", "lat", "lon"],
      attributes: { standard_name: "northward_wind", units: "m s-1" },
      values: atmospheric((t, p, latitude) => {
        const itcz = t === 0 ? -4 : 4;
        return -Math.sign(latitude - itcz) * 5 * Math.exp(-(((latitude - itcz) / 22) ** 2)) * (1 - p * 0.2);
      }),
    },
    {
      name: "eastward_sea_water_velocity", dimensions: ["time", "depth", "lat", "lon"],
      attributes: { standard_name: "eastward_sea_water_velocity", units: "m s-1" },
      values: ocean((t, z, latitude, longitude) => jet(t, z, latitude, longitude)),
    },
    {
      name: "northward_sea_water_velocity", dimensions: ["time", "depth", "lat", "lon"],
      attributes: { standard_name: "northward_sea_water_velocity", units: "m s-1" },
      values: ocean((t, z, latitude, longitude) => 0.28 * jet(t, z, latitude, longitude)),
    },
    {
      name: "air_temperature_on_height", dimensions: ["time", "height", "lat", "lon"],
      attributes: { standard_name: "air_temperature", units: "K" },
      values: elevated((t, z, latitude) => 289 - z * 28 - Math.abs(latitude) * 0.4 + t),
    },
  ]);
}

export function curvilinearVectorFixture(): Buffer {
  const lat = [-20, -20, -20, -20, 0, 1, 0, -1, 20, 20, 20, 20];
  const lon = [-30, -10, 10, 30, -28, -9, 11, 29, -30, -10, 10, 30];
  const values = (offset: number): number[] => [0, 1].flatMap(time => lat.map((latitude, index) =>
    offset + time * 10 + latitude * 0.1 + (lon[index] ?? 0) * 0.01));
  return netcdfFixture({ time: 2, y: 3, x: 4 }, [
    { name: "time", dimensions: ["time"], values: [0, 6], attributes: { axis: "T", standard_name: "time", units: "hours since 2000-01-01" } },
    { name: "lat", dimensions: ["y", "x"], values: lat, attributes: { standard_name: "latitude", units: "degrees_north" } },
    { name: "lon", dimensions: ["y", "x"], values: lon, attributes: { standard_name: "longitude", units: "degrees_east" } },
    { name: "u", dimensions: ["time", "y", "x"], values: values(1), attributes: { coordinates: "lat lon", standard_name: "eastward_wind", units: "m s-1" } },
    { name: "v", dimensions: ["time", "y", "x"], values: values(2), attributes: { coordinates: "lat lon", standard_name: "northward_wind", units: "m s-1" } },
  ]);
}

export function staggeredVectorFixture(): Buffer {
  const lat = [-10, 10];
  const lon = [-20, 0, 20];
  const lonU = [-30, -10, 10, 30];
  const latV = [-20, 0, 20];
  return netcdfFixture({ lat: 2, lon: 3, lon_u: 4, lat_v: 3 }, [
    { name: "lat", dimensions: ["lat"], values: lat, attributes: { axis: "Y", standard_name: "latitude", units: "degrees_north" } },
    { name: "lon", dimensions: ["lon"], values: lon, attributes: { axis: "X", standard_name: "longitude", units: "degrees_east" } },
    { name: "lon_u", dimensions: ["lon_u"], values: lonU, attributes: { axis: "X", standard_name: "longitude", units: "degrees_east" } },
    { name: "lat_v", dimensions: ["lat_v"], values: latV, attributes: { axis: "Y", standard_name: "latitude", units: "degrees_north" } },
    { name: "u", dimensions: ["lat", "lon_u"], values: lat.flatMap(() => lonU), attributes: { standard_name: "eastward_wind", units: "m s-1" } },
    { name: "v", dimensions: ["lat_v", "lon"], values: latV.flatMap(latitude => lon.map(() => latitude)), attributes: { standard_name: "northward_wind", units: "m s-1" } },
  ]);
}
