import { wrapLongitude } from "./geo.ts";
import type { SnowCoverage } from "../data/protocols.ts";

export function snowIndex(coverage: SnowCoverage, longitude: number, latitude: number): number {
  const column = Math.min(coverage.width - 1,
    Math.floor((wrapLongitude(longitude) + 180) / 360 * coverage.width));
  const row = Math.min(coverage.height - 1,
    Math.max(0, Math.floor((90 - latitude) / 180 * coverage.height)));
  return row * coverage.width + column;
}
