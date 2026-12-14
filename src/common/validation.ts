import type { Bounds } from "../domain/geo.ts";

export function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string.`);
  return value;
}

export function optionalText(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : text(value, label);
}

export function positive(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

export function positiveInteger(value: unknown, label: string): number {
  const number = positive(value, label);
  if (!Number.isInteger(number)) throw new Error(`${label} must be an integer.`);
  return number;
}

export function orderedBounds(value: unknown, label: string): Bounds {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) {
    throw new Error(`${label} must contain four finite coordinates.`);
  }
  const [west, south, east, north] = value as number[];
  if (west === undefined || south === undefined || east === undefined || north === undefined
    || west >= east || south >= north) throw new Error(`${label} is not ordered.`);
  return [west, south, east, north];
}

export function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  throw new Error(`${label} must be a boolean.`);
}
