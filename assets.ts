import { publicUrl, type Catalog, type Resource } from "./catalog.ts";
import { bodyBytes, responseFor } from "./transport.ts";
import { HttpError, retry } from "./retry.ts";

export interface Asset {
  readonly kind: "file" | "directory" | "json";
  readonly url: string;
  readonly datasets: readonly string[];
  readonly formats: readonly string[];
  readonly sha256?: string;
}

export function catalogAssets(catalog: Catalog): readonly Asset[] {
  const assets = new Map<string, Asset>();
  function register(dataset: string, resource: Resource, kind: Asset["kind"], url: string, sha256?: string): void {
    const key = kind + " " + url;
    const existing = assets.get(key);
    if (sha256 && existing?.sha256 && sha256 !== existing.sha256) {
      throw new Error("Conflicting catalog checksums for " + url);
    }
    assets.set(key, Object.freeze({ kind, url, sha256: sha256 ?? existing?.sha256,
      datasets: Object.freeze([...new Set([...(existing?.datasets ?? []), dataset])]),
      formats: Object.freeze([...new Set([...(existing?.formats ?? []), ...resource.formats])]),
    }));
  }
  for (const entry of catalog.values()) {
    if (entry.kind !== "dataset") continue;
    for (const resource of entry.resources) {
      if (resource.kind === "service") {
        for (const route of resource.probes ?? []) {
          const kind = route.kind === "directory" || route.kind === "json" ? route.kind : "file";
          register(entry.id, resource, kind, route.url);
        }
      } else {
        const sha = resource.metadata?.sha256;
        const kind = resource.probes?.some(probe => probe.url === resource.url && probe.kind === "json")
          ? "json" : resource.kind;
        register(entry.id, resource, kind, resource.url, typeof sha === "string" ? sha : undefined);
      }
    }
  }
  return [...assets.values()];
}

export async function openAsset(asset: Asset, signal: AbortSignal): Promise<Response> {
  const response = await responseFor(asset.url, signal);
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new HttpError(response);
  }
  return response;
}

export function decodeListing(html: string, asset: Asset): readonly Asset[] {
  if (asset.kind !== "directory") throw new TypeError("Expected a directory asset.");
  if (!/<(?:title|h1)>\s*Index of\b/iu.test(html)) throw new TypeError("Expected an open directory index.");
  const root = new URL(publicUrl(asset.url));
  if (!root.pathname.endsWith("/")) throw new TypeError("Directory path must end with a slash.");
  const members = new Map<string, Asset>();
  for (const [, double, single, bare] of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)) {
    const href = (double ?? single ?? bare).replaceAll("&amp;", "&");
    let url: URL;
    try { url = new URL(href, root); }
    catch { continue; }
    if (url.origin !== root.origin || url.username || url.password || url.search || url.hash
      || /%(?:2f|5c|25)/iu.test(url.pathname) || !url.pathname.startsWith(root.pathname)
      || url.pathname === root.pathname) continue;
    const kind = url.pathname.endsWith("/") ? "directory" : "file";
    members.set(url.href, { ...asset, kind, url: url.href, sha256: undefined });
  }
  return [...members.values()];
}

export async function listAsset(asset: Asset, signal: AbortSignal): Promise<readonly Asset[]> {
  const response = await retry(() => openAsset(asset, AbortSignal.any([signal, AbortSignal.timeout(20_000)])), signal);
  if (response.url && new URL(response.url).origin !== new URL(asset.url).origin) {
    await response.body?.cancel();
    throw new Error("Directory index redirected to another publisher.");
  }
  const bytes = await bodyBytes(response, 4 * 1024 * 1024, signal);
  return decodeListing(new TextDecoder().decode(bytes), asset);
}


export const previewLimit = 65_536;

export interface Preview {
  readonly kind: "preview";
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentType: string;
  readonly complete: boolean;
}

export async function previewAsset(asset: Asset, signal: AbortSignal): Promise<Preview> {
  if (asset.kind === "directory") throw new TypeError("Use directory listing for this resource.");
  return retry(async () => {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    let response: Response;
    try { response = await responseFor(asset.url, requestSignal, { Range: `bytes=0-${previewLimit - 1}` }); }
    catch (error) {
      requestSignal.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
      response = await openAsset(asset, requestSignal);
    }
    if (response.status === 416) {
      await response.body?.cancel();
      response = await openAsset(asset, requestSignal);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing preview body.");
    const bytes = new Uint8Array(previewLimit);
    let length = 0;
    let ended = false;
    try {
      if (!response.ok) throw new HttpError(response);
      if (response.status === 206) {
        const range = response.headers.get("content-range");
        if (range && !range.startsWith("bytes 0-")) throw new Error("Preview did not begin at the first byte.");
      }
      while (length < bytes.length) {
        const chunk = await reader.read();
        if (chunk.done) {
          ended = true;
          break;
        }
        const sample = chunk.value.subarray(0, bytes.length - length);
        bytes.set(sample, length);
        length += sample.length;
      }
      if (!length) throw new Error("The resource was empty.");
      const contentType = response.headers.get("content-type") ?? "";
      if (asset.kind === "file" && /^\s*<(?:!doctype html|html\b)/iu.test(new TextDecoder().decode(bytes.subarray(0, 512)))) {
        throw new Error("Provider returned HTML instead of a data file.");
      }
      const total = response.headers.get("content-range")?.match(/\/(\d+)$/u)?.[1];
      return { kind: "preview", bytes: bytes.slice(0, length), contentType,
        complete: response.status === 206 ? Number(total) === length : ended };
    } finally { await reader.cancel(); }
  }, signal);
}
