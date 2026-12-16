import { cachedCatalog, cacheVerifiedCatalog, catalogPath } from "./catalog-cache.ts";
import { parseCatalog, type Catalog } from "./catalog.ts";
import { indexDatasources } from "./datasource-search.ts";
import { catalogLimit, DataError, datasourceQueryLimit, entryPageLimit, resourceLimit, type Operation, type ResourceRead, type ResourceResult, type Result } from "./protocol.ts";
import { decodeJson, jsonBytes, readRange, request } from "./transport.ts";
import { resolveRoute, ResourceAccess } from "./resource-access.ts";

async function readResource(catalog: Catalog, selection: ResourceRead, signal: AbortSignal): Promise<ResourceResult> {
  const { datasetId, resourceIndex, probeIndex } = selection;
  const { resource, route } = resolveRoute(catalog, selection);
  const provenance = {
    datasetId, resourceIndex, probeIndex, sourceSha256: catalog.summary.sourceSha256,
    provider: resource.provider, url: route.url, verificationGroup: resource.verificationGroup,
  };
  if (selection.kind === "range") {
    if (route.kind !== "file" && route.kind !== "range" && route.kind !== "tiff") {
      throw new DataError("invalid-selection", "Select a file or range route for a byte read.");
    }
    const { first, last } = selection;
    const bytes = await readRange(route.url, first, last, signal);
    return { ...provenance, kind: "range", first, last, bytes };
  }
  if (selection.kind !== "json" || route.kind !== "json") {
    throw new DataError("invalid-selection", "Select a declared JSON route for a JSON read.");
  }
  const response = await request(route.url, signal, { cache: "no-store" });
  const bytes = await jsonBytes(response, resourceLimit, signal);
  try {
    return { ...provenance, kind: "json", value: decodeJson(bytes) };
  } catch {
    throw new DataError("unsupported-response", "Provider returned malformed JSON.");
  }
}

export class DataSession {
  readonly #origin: string;
  readonly #cacheMetadata: boolean;
  readonly #resources = new ResourceAccess();
  #catalog?: Catalog;
  #search?: ReturnType<typeof indexDatasources>;
  #url?: string;
  #loading = false;

  constructor(origin: string, cacheMetadata: boolean) {
    this.#origin = origin;
    this.#cacheMetadata = cacheMetadata;
  }

  async #load(url: string, signal: AbortSignal): Promise<Result> {
    const address = URL.parse(url);
    if (!address || address.origin !== this.#origin || !address.pathname.endsWith(`/${catalogPath}`)
      || address.search || address.hash || address.username || address.password) {
      throw new DataError("invalid-selection", "Load the verified catalog.json from the application origin.");
    }
    if (this.#loading) throw new DataError("capacity", "The verified catalog is already loading.");
    if (this.#catalog) {
      if (this.#url !== address.href) throw new DataError("invalid-selection", "Open another data session to change catalogs.");
      return this.#catalog.summary;
    }
    this.#loading = true;
    try {
      let cached = false;
      const response = await request(address.href, signal, { mode: "same-origin", redirect: "error", cache: "no-cache" })
        .catch(async (error: unknown) => {
          if (!this.#cacheMetadata || !(error instanceof DataError) || error.code !== "network") throw error;
          const fallback = await cachedCatalog(address.href)?.catch(() => undefined);
          if (!fallback) throw error;
          cached = true;
          return fallback;
        });
      const bytes = await jsonBytes(response, catalogLimit, signal);
      let catalog: Catalog;
      try {
        catalog = parseCatalog(decodeJson(bytes));
      } catch (error) {
        throw new DataError("invalid-catalog", error instanceof Error ? error.message : "Invalid verified catalog.");
      }
      signal.throwIfAborted();
      this.#url = address.href;
      this.#catalog = catalog;
      if (this.#cacheMetadata && !cached) {
        await cacheVerifiedCatalog(address.href, bytes).catch((error: unknown) => console.warn("Datasource metadata cache failed", error));
      }
      return catalog.summary;
    } finally {
      this.#loading = false;
    }
  }

  async execute(operation: Operation, signal: AbortSignal): Promise<Result> {
    signal.throwIfAborted();
    if (operation.kind === "load") return this.#load(operation.url, signal);
    const catalog = this.#catalog;
    if (!catalog) throw new DataError("invalid-selection", "Load the verified catalog first.");
    switch (operation.kind) {
      case "entry":
        return catalog.byId.get(operation.entryId);
      case "datasourceFacets":
        return (this.#search ??= indexDatasources(catalog.entries)).facets;
      case "page":
      case "datasources": {
        const { offset, limit } = operation;
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > entryPageLimit) {
          throw new DataError("invalid-selection", `Select a metadata page of 1 to ${entryPageLimit} entries.`);
        }
        let matches = catalog.entries;
        if (operation.kind === "datasources") {
          if (operation.query.length > datasourceQueryLimit) {
            throw new DataError("invalid-selection", `Use at most ${datasourceQueryLimit} characters to search.`);
          }
          if (operation.filters?.year !== undefined && operation.filters.year !== "undated"
            && (!Number.isInteger(operation.filters.year) || operation.filters.year < 1 || operation.filters.year > 9999)) {
            throw new DataError("invalid-selection", "Select a catalog year.");
          }
          matches = (this.#search ??= indexDatasources(catalog.entries)).search(operation.query, operation.filters);
        }
        const entries = matches.slice(offset, offset + limit).map(({ id, name, kind, categories }) => ({ id, name, kind, categories }));
        return { entries, total: matches.length };
      }
      case "read":
        return readResource(catalog, operation.selection, signal);
      case "access":
        return this.#resources.read(catalog, operation.selection, operation.request, operation.cache, signal);
      case "clearResourceCache":
        this.#resources.clear();
        return;
    }
  }
}
