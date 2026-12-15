import { FieldError, type FieldReadRequest, type FieldViewport } from "../fields/protocols.ts";

const MAX_VIEWPORT_CELLS = 4_194_304;

export function viewportRequests(viewport: FieldViewport): FieldReadRequest[] {
  if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)
    || viewport.width < 1 || viewport.height < 1 || viewport.bounds.length === 0 || viewport.bounds.length > 2) {
    throw new FieldError("invalid-request", "A viewport requires positive dimensions and geographic bounds.");
  }
  for (const [west, south, east, north] of viewport.bounds) {
    if (![west, south, east, north].every(Number.isFinite)
      || west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) {
      throw new FieldError("invalid-request", "Viewport bounds must be ordered geographic rectangles.");
    }
  }
  const scale = Math.min(1, 4096 / viewport.width, 4096 / viewport.height,
    Math.sqrt(MAX_VIEWPORT_CELLS / (viewport.width * viewport.height)));
  const width = Math.min(MAX_VIEWPORT_CELLS / 2, Math.max(viewport.bounds.length * 2, Math.floor(viewport.width * scale)));
  const height = Math.min(Math.floor(MAX_VIEWPORT_CELLS / width), Math.max(2, Math.floor(viewport.height * scale)));
  const span = viewport.bounds.reduce((total, bounds) => total + bounds[2] - bounds[0], 0);
  let remaining = width;
  return viewport.bounds.map((bounds, index) => {
    const columns = index === viewport.bounds.length - 1 ? remaining
      : Math.min(remaining - 2, Math.max(2, Math.floor(width * ((bounds[2] - bounds[0]) / span))));
    remaining -= columns;
    return { bounds, height, width: columns };
  });
}
