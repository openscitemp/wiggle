import { FieldError } from "../fields/protocols.ts";
import type { ScenarioStep } from "./protocols.ts";

export function utcHour(value: string): number {
  const date = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/u.test(value) || !Number.isFinite(date)
    || new Date(date).toISOString().replace(".000Z", "Z") !== value) {
    throw new FieldError("invalid-request", "A scenario interval needs an exact UTC hour.");
  }
  return date;
}

export function scenarioInterval(step: ScenarioStep): { start: number; end: number } {
  const start = utcHour(step.date);
  if (step.hours !== undefined) {
    if (step.months !== undefined || !Number.isSafeInteger(step.hours) || step.hours < 1 || step.hours > 24) {
      throw new FieldError("invalid-request", "An hourly scenario step needs 1 to 24 hours.");
    }
    return { start, end: start + step.hours * 3_600_000 };
  }
  const date = new Date(start);
  if (step.months !== 1 || date.getUTCDate() !== 1 || date.getUTCHours() !== 0) {
    throw new FieldError("invalid-request", "A calendar-month step must begin at midnight on the first day of the month.");
  }
  date.setUTCMonth(date.getUTCMonth() + 1);
  return { start, end: date.getTime() };
}
