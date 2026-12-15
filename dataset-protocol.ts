import type { Resource } from "./catalog.ts";
import type { Payload, Selection } from "./data.ts";

export type DecodeMessage =
  | { readonly kind: "read"; readonly id: number; readonly resource: Resource; readonly selection: Selection }
  | { readonly kind: "cancel"; readonly id: number };

export type DecodeResult =
  | { readonly kind: "data"; readonly id: number; readonly payload: Payload }
  | { readonly kind: "error"; readonly id: number; readonly message: string };

export function supportsResource(resource: Resource): boolean {
  return resource.kind === "file" && resource.formats.some(format => ["geojson", "geotiff", "netcdf"].includes(format));
}
