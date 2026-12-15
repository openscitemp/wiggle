import { parseCatalog, type Bounds, type Catalog, type Resource } from "./catalog.ts";
import { bodyBytes } from "./transport.ts";

export * from "./catalog.ts";
export * from "./transport.ts";

export interface Selection {
  readonly variable: string;
  readonly bounds?: Bounds;
  readonly crs?: string;
  readonly shape?: readonly [rows: number, columns: number];
  readonly coordinates?: Readonly<Record<string, number | string>>;
}
export type Payload =
  | { readonly kind: "grid"; readonly crs: string; readonly bounds: Bounds;
      readonly shape: readonly [rows: number, columns: number]; readonly values: Float32Array; readonly mask: Uint8Array; readonly units?: string }
  | { readonly kind: "features"; readonly crs: string; readonly features: readonly object[] }
  | { readonly kind: "series"; readonly coordinates: Float64Array; readonly values: Float32Array; readonly units?: string };
export type Batch = Payload & { readonly provenance: readonly { readonly id: string; readonly provider: string; readonly url?: string }[] };

export interface DatasetDriver {
  supports(resource: Resource): boolean;
  read(resource: Resource, selection: Selection, signal: AbortSignal): Promise<Payload>;
}

export async function loadCatalog(url: URL, signal = AbortSignal.timeout(30_000)): Promise<Catalog> {
  const response = await fetch(url, { signal, credentials: "omit" });
  return parseCatalog(JSON.parse(new TextDecoder().decode(await bodyBytes(response, 4 * 1024 * 1024, signal))));
}

export class DataRuntime {
  readonly #lifetime = new AbortController();

  readonly #catalog: Catalog;
  readonly #drivers: readonly DatasetDriver[];

  constructor(catalog: Catalog, drivers: readonly DatasetDriver[]) {
    this.#catalog = catalog;
    this.#drivers = [...drivers];
  }

  async read(id: string, selection: Selection, signal: AbortSignal): Promise<Batch> {
    const operation = AbortSignal.any([signal, this.#lifetime.signal]);
    operation.throwIfAborted();
    const entry = this.#catalog.get(id);
    if (entry?.kind !== "dataset") throw new Error("Unknown dataset: " + id);
    for (const resource of entry.resources) {
      const driver = this.#drivers.find(candidate => candidate.supports(resource));
      if (!driver) continue;
      const output = await driver.read(resource, selection, operation);
      operation.throwIfAborted();
      return { ...output, provenance: [{ id, provider: resource.provider, url: resource.url }] };
    }
    throw new Error("No installed driver for " + id);
  }

  close(): void { this.#lifetime.abort(); }
}

export { createWorkerDriver, type WorkerDriver } from "./worker-driver.ts";
export * from "./scenario.ts";
export * from "./assets.ts";
