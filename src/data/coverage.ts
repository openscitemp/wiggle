import { DataError } from "./protocol.ts";

export type CoverageAxis = Readonly<{ values: readonly (number | string)[] }>
  | Readonly<{ start: number; stop: number; num: number }>;
export type CoverageRange = Readonly<{
  axisNames: readonly string[];
  shape: readonly number[];
  values: readonly (number | null)[];
}>;
export type Coverage = Readonly<{
  domainType: string;
  axes: Readonly<Record<string, CoverageAxis>>;
  referencing: readonly Readonly<{ coordinates: readonly string[]; system: Readonly<Record<string, unknown>> }>[];
  parameters: Readonly<Record<string, unknown>>;
  ranges: Readonly<Record<string, CoverageRange>>;
  sampleTimeLabel?: string;
}>;

const cellLimit = 100_000;
const horizontalSystems = ["GeographicCRS", "GeocentricCRS", "ProjectedCRS"];
const referenceSystems = [...horizontalSystems, "VerticalCRS", "TemporalRS", "IdentifierRS"];

function requireCoverage(condition: unknown, field: string): asserts condition {
  if (!condition) throw new DataError("unsupported-response", `Unsupported or invalid inline CoverageJSON ${field}.`);
}

function object(value: unknown, field: string): Record<string, unknown> {
  requireCoverage(value && typeof value === "object" && !Array.isArray(value), field);
  return value as Record<string, unknown>;
}

function cardinality(axis: CoverageAxis): number {
  return "values" in axis ? axis.values.length : axis.num;
}

export function parseCoverage(value: unknown, fixedTimeLabel?: string): Coverage {
  const root = object(value, "document");
  requireCoverage(root.type === "Coverage", "type");
  const domain = object(root.domain, "domain");
  const { domainType } = domain;
  requireCoverage(domain.type === "Domain" && (domainType === "Grid" || domainType === "Point" || domainType === "PointSeries"
    || domainType === "VerticalProfile"), "domain type");
  const axisEntries = Object.entries(object(domain.axes, "axes"));
  requireCoverage(axisEntries.length > 0 && axisEntries.length <= 6, "axis count");
  const axes = Object.fromEntries(axisEntries.map(([name, raw]): [string, CoverageAxis] => {
    const axis = object(raw, `axis ${name}`);
    requireCoverage(axis.dataType === undefined || axis.dataType === "primitive", `axis ${name} primitive type`);
    requireCoverage(axis.coordinates === undefined, `axis ${name} coordinates`);
    const { values } = axis;
    if (Array.isArray(values)) {
      requireCoverage(values.length > 0 && values.length <= cellLimit && values.every(value =>
        typeof value === typeof values[0] && (typeof value === "string" ? value.length > 0 : Number.isFinite(value))), `axis ${name} values`);
      return [name, { values }];
    }
    const { start, stop, num } = axis;
    requireCoverage(typeof start === "number" && typeof stop === "number" && Number.isFinite(start) && Number.isFinite(stop)
      && typeof num === "number" && Number.isSafeInteger(num) && num > 0 && num <= cellLimit && (num !== 1 || start === stop), `axis ${name} bounds`);
    return [name, { start, stop, num }];
  }));
  requireCoverage(Array.isArray(domain.referencing) && domain.referencing.length > 0 && domain.referencing.length <= axisEntries.length, "referencing");
  const referenced = new Set<string>();
  const referencing = domain.referencing.map(raw => {
    const reference = object(raw, "reference");
    const { coordinates } = reference;
    requireCoverage(Array.isArray(coordinates) && coordinates.length > 0, "reference coordinates");
    const system = object(reference.system, "reference system");
    requireCoverage(typeof system.type === "string" && referenceSystems.includes(system.type), "reference system type");
    const horizontal = horizontalSystems.includes(system.type);
    if (horizontal || system.type === "VerticalCRS") {
      requireCoverage(typeof system.id === "string" && system.id, "spatial reference system identifier");
    }
    for (const coordinate of coordinates) {
      requireCoverage(typeof coordinate === "string" && Object.hasOwn(axes, coordinate) && !referenced.has(coordinate), "reference coordinate");
      if (coordinate === "x" || coordinate === "y" || coordinate === "z") {
        const axis = axes[coordinate];
        requireCoverage(horizontal || (coordinate === "z" && system.type === "VerticalCRS"), `spatial reference for ${coordinate}`);
        requireCoverage(!("values" in axis) || axis.values.every(value => typeof value === "number"), `numeric coordinates for ${coordinate}`);
      }
      if (coordinate === "t") requireCoverage(system.type === "TemporalRS", "temporal reference for t");
      referenced.add(coordinate);
    }
    return { coordinates, system };
  });
  if (Object.hasOwn(axes, "x") || Object.hasOwn(axes, "y")) {
    requireCoverage(referencing.some(({ coordinates }) => coordinates.includes("x") && coordinates.includes("y")), "shared x/y reference");
  }
  let sampleTimeLabel: string | undefined;
  for (const [name, axis] of Object.entries(axes)) {
    if (referenced.has(name)) continue;
    requireCoverage(name === "t" && fixedTimeLabel !== undefined && "values" in axis
      && axis.values.length === 1 && axis.values[0] === fixedTimeLabel, `missing reference for ${name}`);
    sampleTimeLabel = fixedTimeLabel;
  }
  const parameters = object(root.parameters, "parameters");
  const rangeEntries = Object.entries(object(root.ranges, "ranges"));
  requireCoverage(rangeEntries.length > 0, "range count");
  let cells = 0;
  const ranges = Object.fromEntries(rangeEntries.map(([name, raw]): [string, CoverageRange] => {
    const range = object(raw, `range ${name}`);
    const { axisNames, shape, values, dataType } = range;
    requireCoverage(range.type === "NdArray" && (dataType === "integer" || dataType === "float") && Object.hasOwn(parameters, name), `range ${name} type`);
    requireCoverage(Array.isArray(axisNames) && axisNames.length > 0 && new Set(axisNames).size === axisNames.length
      && axisNames.every(axis => typeof axis === "string" && Object.hasOwn(axes, axis)), `range ${name} axes`);
    requireCoverage(Array.isArray(shape) && shape.length === axisNames.length
      && shape.every((size, index) => size === cardinality(axes[axisNames[index]])), `range ${name} shape`);
    const length = shape.reduce((product, size) => product * size, 1);
    cells += length;
    requireCoverage(cells <= cellLimit && Array.isArray(values) && values.length === length && values.every(value =>
      value === null || (Number.isFinite(value) && (dataType === "float" || Number.isSafeInteger(value)))), `range ${name} values`);
    return [name, { axisNames, shape, values }];
  }));
  return { domainType, axes, referencing, parameters, ranges, sampleTimeLabel };
}

/** Read an inline numeric cell using the range's declared row-major axis order. */
export function coverageValue(coverage: Coverage, parameter: string, indices: Readonly<Record<string, number>>): number | null {
  const range = Object.hasOwn(coverage.ranges, parameter) ? coverage.ranges[parameter] : undefined;
  if (!range || Object.keys(indices).length !== range.axisNames.length) {
    throw new DataError("invalid-selection", "Select a coverage parameter and one index per axis.");
  }
  const offset = range.axisNames.reduce((offset, axis, index) => {
    const coordinate = indices[axis];
    const size = range.shape[index];
    if (!Object.hasOwn(indices, axis) || !Number.isSafeInteger(coordinate) || coordinate < 0 || coordinate >= size) {
      throw new DataError("invalid-selection", "A coverage index is outside its axis.");
    }
    return offset * size + coordinate;
  }, 0);
  return range.values[offset];
}
