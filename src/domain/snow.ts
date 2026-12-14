import { wrapLongitude } from "./geo.ts";

export const LAND_SNOW = 2;
export const SNOW_COLOR = [248, 252, 255, 218] as const;

export function snowPosition(width: number, height: number, longitude: number, latitude: number): [number, number] {
  const column = Math.floor((wrapLongitude(longitude) + 180) / 360 * width);
  const row = Math.min(height - 1,
    Math.max(0, Math.floor((90 - latitude) / 180 * height)));
  return [row, column];
}

export function snowObservationDate(year: number, day: number): Date {
  if (!Number.isInteger(day) || day < 1) throw new Error("Invalid observation day.");
  const date = new Date(Date.UTC(year, 0, day));
  if (date.getUTCFullYear() !== year) throw new Error("Observation day outside the archive year.");
  return date;
}

export function snowReading(value: number): string {
  switch (value) {
    case 0:
    case 3:
    case 110:
      return "Outside land snow coverage";
    case 1:
      return "Snow-free land";
    case LAND_SNOW:
      return "Snow or ice on land";
    default:
      return "Land cover undetermined";
  }
}
