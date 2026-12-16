import type { Catalog, Probe, Resource } from "./catalog.ts";
import { parseCoverage, type Coverage } from "./coverage.ts";
import { parseFeatures, parseTable, type Bounds, type Features, type Table } from "./formats.ts";
import { geoMetSelection } from "./geomet.ts";
import { DataError, resourceLimit, type ResourceSelection } from "./protocol.ts";
import { decodeJson, jsonBytes, readProperPrefix, readRange, request } from "./transport.ts";

export type ReadRequest =
  | Readonly<{ kind: "range"; first: number; last: number }>
  | Readonly<{ kind: "json" }>
  | Readonly<{ kind: "features"; bounds?: Bounds; limit?: number }>
  | Readonly<{ kind: "coverage"; bounds?: Bounds }>
  | Readonly<{ kind: "table"; maxBytes?: number; maxRows?: number }>;
export type ReadOptions = Readonly<{ cache?: "default" | "reload" | "none"; signal?: AbortSignal }>;
export type AccessPayload =
  | Readonly<{ kind: "range"; bytes: Uint8Array<ArrayBuffer>; first: number; last: number }>
  | Readonly<{ kind: "json"; value: unknown }>
  | Readonly<{ kind: "table"; value: Table }>
  | Readonly<{ kind: "features"; value: Features }>
  | Readonly<{ kind: "coverage"; value: Coverage }>;
export type ReadProvenance = Readonly<{
  sourceSha256: string;
  datasetId: string;
  provider: string;
  url: string;
  declaredUrl: string;
  scope: "resource" | "declared-route";
  verificationGroup?: string;
}>;
export type AccessResult = Readonly<{ data: AccessPayload; provenance: ReadProvenance; cached: boolean }>;
type Route = Readonly<{ url: string; kind: Resource["kind"] | Probe["kind"] }>;

export function routeCapabilities(resource: Resource, route: Route): readonly ReadRequest["kind"][] {
  if (route.kind === "json") {
    const supported: ReadRequest["kind"][] = ["json"];
    if (resource.formats.includes("geojson")) supported.push("features");
    if (resource.formats.includes("coveragejson")) supported.push("coverage");
    return supported;
  }
  if (route.kind !== "file" && route.kind !== "range" && route.kind !== "tiff") return [];
  const delimited = resource.formats.includes("csv") !== resource.formats.includes("tsv");
  const compressed = resource.formats.some(format => ["zip", "gzip", "gz", "bzip2", "tar"].includes(format))
    || /\.(?:zip|gz|bz2|xz|zst|7z)$/iu.test(new URL(route.url).pathname);
  return route.kind === "file" && delimited && !compressed ? ["range", "table"] : ["range"];
}

export function resourceRoutes(resource: Resource) {
  const candidates: { route: Probe; probeIndex?: number }[] = (resource.probes ?? []).map((route, probeIndex) => ({ route, probeIndex }));
  if (resource.kind === "file") candidates.unshift({ route: { kind: resource.kind, url: resource.url }, probeIndex: undefined });
  const seen = new Set<string>();
  return candidates.flatMap(({ route, probeIndex }) => {
    const key = `${route.kind} ${route.url}`;
    const supports = routeCapabilities(resource, route);
    if (seen.has(key) || !supports.length) return [];
    seen.add(key);
    return [{ ...route, probeIndex, supports }];
  });
}

export function resolveRoute(catalog: Catalog, { datasetId, resourceIndex, probeIndex }: ResourceSelection) {
  const dataset = catalog.byId.get(datasetId);
  const resource = dataset?.kind === "dataset" && Number.isSafeInteger(resourceIndex) && resourceIndex >= 0
    ? dataset.resources[resourceIndex] : undefined;
  if (!resource) throw new DataError("invalid-selection", "Select a resource from a catalog dataset.");
  const explicit = probeIndex !== undefined && Number.isSafeInteger(probeIndex) && probeIndex >= 0
    ? resource.probes?.[probeIndex] : undefined;
  const route = probeIndex === undefined && resource.kind === "file" ? resource : explicit;
  if (!route) throw new DataError("invalid-selection", "Select a declared access route for this resource.");
  return { resource, route };
}

const cacheBudget = 8 * 1024 * 1024;
const cacheLifetime = 5 * 60 * 1000;
const cacheEntries = 128;
type CacheEntry = Readonly<{ bytes: Uint8Array<ArrayBuffer>; expires: number; requestId: number }>;

export class ResourceAccess {
  readonly #cache = new Map<string, CacheEntry>();
  #size = 0;
  #generation = 0;
  #nextRequest = 0;

  clear(): void {
    this.#cache.clear();
    this.#size = 0;
    this.#generation++;
  }

  #remove(key: string): void {
    const entry = this.#cache.get(key);
    if (entry) this.#size -= entry.bytes.byteLength;
    this.#cache.delete(key);
  }

  async read(catalog: Catalog, selection: ResourceSelection, spec: ReadRequest,
    policy: NonNullable<ReadOptions["cache"]>, signal: AbortSignal): Promise<AccessResult> {
    signal.throwIfAborted();
    const { resource, route } = resolveRoute(catalog, selection);
    if (!routeCapabilities(resource, route).includes(spec.kind)) {
      throw new DataError("invalid-selection", "The selected route does not support this representation.");
    }
    if (policy !== "default" && policy !== "reload" && policy !== "none") throw new DataError("invalid-selection", "Unknown cache policy.");
    const query = spec.kind === "features" || spec.kind === "coverage"
      ? geoMetSelection(resource, route.url, spec.kind, spec.bounds, spec.kind === "features" ? spec.limit : undefined)
      : { url: route.url };
    const { url: target } = query;
    let maxRows = 250;
    let maxBytes = 65_536;
    let options: readonly number[] = [];
    if (spec.kind === "table") {
      maxRows = spec.maxRows ?? maxRows;
      maxBytes = spec.maxBytes ?? maxBytes;
      if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 5_000 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > resourceLimit) {
        throw new DataError("invalid-selection", "Use a table preview of at most 5,000 rows and 1 MiB.");
      }
      options = [maxBytes];
    } else if (spec.kind === "range") options = [spec.first, spec.last];
    const representation = spec.kind === "features" || spec.kind === "coverage" ? "json" : spec.kind;
    const key = JSON.stringify([target, representation, options]);
    const requestId = this.#nextRequest++;
    const generation = this.#generation;
    const current = policy === "default" ? this.#cache.get(key) : undefined;
    const cached = current !== undefined && current.expires > Date.now();
    if (current && !cached) this.#remove(key);

    let bytes: Uint8Array<ArrayBuffer>;
    if (cached) bytes = current.bytes;
    else if (spec.kind === "range") bytes = await readRange(route.url, spec.first, spec.last, signal);
    else if (spec.kind === "table") bytes = await readProperPrefix(route.url, maxBytes, signal);
    else bytes = await jsonBytes(await request(target, signal, { cache: "no-store", redirect: target === route.url ? "follow" : "error" }), resourceLimit, signal);

    let data: AccessPayload;
    if (spec.kind === "range") data = { kind: "range", bytes: cached ? bytes.slice() : bytes, first: spec.first, last: spec.last };
    else if (spec.kind === "table") data = { kind: "table", value: parseTable(bytes, false, resource.formats.includes("tsv") ? "\t" : ",", maxRows) };
    else {
      let value: unknown;
      try { value = decodeJson(bytes); }
      catch { throw new DataError("unsupported-response", "Provider returned malformed JSON."); }
      if (spec.kind === "features") {
        const features = parseFeatures(value);
        if (query.featureLimit !== undefined && features.features.length > query.featureLimit) {
          throw new DataError("unsupported-response", "The feature response exceeded the requested result limit.");
        }
        data = { kind: "features", value: features };
      } else if (spec.kind === "coverage") data = { kind: "coverage", value: parseCoverage(value, query.fixedTimeLabel) };
      else data = { kind: "json", value };
    }
    signal.throwIfAborted();
    if (cached) {
      this.#cache.delete(key);
      this.#cache.set(key, current);
    } else if (policy !== "none" && generation === this.#generation && (this.#cache.get(key)?.requestId ?? -1) < requestId) {
      this.#remove(key);
      this.#cache.set(key, { bytes: spec.kind === "range" ? bytes.slice() : bytes, expires: Date.now() + cacheLifetime, requestId });
      this.#size += bytes.byteLength;
      while (this.#size > cacheBudget || this.#cache.size > cacheEntries) this.#remove(this.#cache.keys().next().value!);
    }
    return { data, cached, provenance: { datasetId: selection.datasetId, sourceSha256: catalog.summary.sourceSha256,
      provider: resource.provider, url: target, declaredUrl: route.url, scope: selection.probeIndex === undefined ? "resource" : "declared-route",
      verificationGroup: resource.verificationGroup } };
  }
}
