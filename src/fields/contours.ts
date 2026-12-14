import type { LineBatch, ScalarTile } from "./protocols.ts";

function crossing(first: number, second: number, level: number): number | undefined {
  if (!Number.isFinite(first) || !Number.isFinite(second) || (first < level) === (second < level)) return undefined;
  return first === second ? 0.5 : (level - first) / (second - first);
}

export function contoursFromRaster(tile: ScalarTile, levels: readonly number[], generation = tile.generation): LineBatch {
  const { width, height } = tile;
  const selectedLevels = levels.length > 0 ? levels : Number.isFinite(tile.min) && Number.isFinite(tile.max) && tile.max > tile.min
    ? Array.from({ length: 9 }, (_, index) => tile.min + (tile.max - tile.min) * (index + 1) / 10) : [];
  if (width < 2 || height < 2 || selectedLevels.length === 0) {
    return { generation, kind: "lines", positions: new Float32Array(), values: new Float32Array() };
  }
  const [west, south, east, north] = tile.bounds;
  const affine = tile.topology.kind === "regular" ? tile.topology.affine
    : [west + (east - west) / width / 2, north + (south - north) / height / 2, (east - west) / width, (south - north) / height];
  const xAt = (column: number): number => affine[0] + affine[2] * column;
  const yAt = (row: number): number => affine[1] + affine[3] * row;
  const positions: number[] = [];
  const values: number[] = [];
  const add = (level: number, first: [number, number], second: [number, number]): void => {
    positions.push(...first, ...second);
    values.push(level);
  };

  for (const level of selectedLevels) {
    for (let row = 0; row < height - 1; row++) {
      for (let column = 0; column < width - 1; column++) {
        const northwest = row * width + column;
        const northeast = northwest + 1;
        const southwest = northwest + width;
        const southeast = southwest + 1;
        if (tile.mask[northwest] !== 1 || tile.mask[northeast] !== 1
          || tile.mask[southwest] !== 1 || tile.mask[southeast] !== 1) continue;
        const points: [number, number][] = [];
        const northCrossing = crossing(tile.values[northwest] ?? Number.NaN, tile.values[northeast] ?? Number.NaN, level);
        const eastCrossing = crossing(tile.values[northeast] ?? Number.NaN, tile.values[southeast] ?? Number.NaN, level);
        const southCrossing = crossing(tile.values[southwest] ?? Number.NaN, tile.values[southeast] ?? Number.NaN, level);
        const westCrossing = crossing(tile.values[northwest] ?? Number.NaN, tile.values[southwest] ?? Number.NaN, level);
        if (northCrossing !== undefined) points.push([xAt(column + northCrossing), yAt(row)]);
        if (eastCrossing !== undefined) points.push([xAt(column + 1), yAt(row + eastCrossing)]);
        if (southCrossing !== undefined) points.push([xAt(column + southCrossing), yAt(row + 1)]);
        if (westCrossing !== undefined) points.push([xAt(column), yAt(row + westCrossing)]);
        if (points.length === 2 && points[0] && points[1]) add(level, points[0], points[1]);
        else if (points.length === 4 && points[0] && points[1] && points[2] && points[3]) {
          const center = ((tile.values[northwest] ?? 0) + (tile.values[northeast] ?? 0)
            + (tile.values[southwest] ?? 0) + (tile.values[southeast] ?? 0)) / 4;
          if (center >= level) {
            add(level, points[0], points[3]);
            add(level, points[1], points[2]);
          } else {
            add(level, points[0], points[1]);
            add(level, points[2], points[3]);
          }
        }
      }
    }
  }
  return { generation, kind: "lines", positions: Float32Array.from(positions), values: Float32Array.from(values) };
}
