import type { Asset, Preview } from "./assets.ts";
import type { Resource } from "./catalog.ts";
import type { Payload, Selection } from "./data.ts";

export type DataOperation =
  | { readonly kind: "read"; readonly resource: Resource; readonly selection: Selection }
  | { readonly kind: "preview" | "browse"; readonly asset: Asset };
export type DecodeMessage = { readonly id: number } & (DataOperation | { readonly kind: "cancel" });
export type WorkerData = Payload | Preview | { readonly kind: "directory"; readonly assets: readonly Asset[] };
export type DecodeResult =
  | { readonly kind: "data"; readonly id: number; readonly payload: WorkerData }
  | { readonly kind: "error"; readonly id: number; readonly message: string };

export function supportsResource(resource: Resource): boolean {
  return resource.kind === "file" && resource.formats.some(format => ["geojson", "geotiff", "netcdf"].includes(format));
}
