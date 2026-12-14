import { wrapLongitude } from "./geo.ts";
import type { CoverageSample } from "../data/protocols.ts";

export const SNOW_COLOR = [248, 252, 255, 218] as const;

export function snowPosition(width: number, height: number, longitude: number, latitude: number): [number, number] {
  const column = Math.floor((wrapLongitude(longitude) + 180) / 360 * width);
  const row = Math.min(height - 1,
    Math.max(0, Math.floor((90 - latitude) / 180 * height)));
  return [row, column];
}

export function snowReading(sample: CoverageSample): string {
  if (sample.status === "outside") return "Outside land snow coverage";
  if (sample.status !== "available") return "Land cover undetermined";
  if (sample.value <= 0) return "Snow-free land";
  if (sample.value >= 1) return "Snow or ice on land";
  return `${Math.round(sample.value * 100)}% snow cover`;
}
