import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import { sourceUrl } from "./dataset-manifest.ts";
import type { DatasetAsset, DatasetReadOptions } from "./dataset-protocols.ts";

/** Bound catalog metadata and directory listings; observation bodies remain streamed. */
export async function readMetadata(response: Response, signal?: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The metadata response has no body.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 4 * 1024 * 1024) throw new Error("Catalog metadata or directory listing exceeds 4 MiB.");
      chunks.push(value);
    }
    signal?.throwIfAborted();
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function openDatasetAsset(
  asset: DatasetAsset,
  options: DatasetReadOptions = {},
  fetcher: Fetcher = fetch,
): Promise<Response> {
  options.signal?.throwIfAborted();
  if (asset.kind !== "file") throw new Error("Browse a directory before opening an observation file.");
  const headers = new Headers();
  if (options.range) {
    const { start, end } = options.range;
    if (!Number.isSafeInteger(start) || start < 0
      || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
      throw new Error("A byte range needs ordered, non-negative integer offsets.");
    }
    headers.set("Range", "bytes=" + start + "-" + (end ?? ""));
  }
  const response = await detachFetcher(fetcher)(sourceUrl(asset.url, "Dataset asset URL"), {
    mode: "cors", credentials: "omit", cache: "no-store", headers, signal: options.signal,
  });
  let failure: string | undefined;
  if (!response.ok || response.type === "opaque" || !response.body) failure = "Dataset request failed with HTTP " + response.status + ".";
  else if (/text\/html/iu.test(response.headers.get("content-type") ?? "")) failure = "The data endpoint returned HTML instead of observations.";
  else if (options.range && response.status !== 206) failure = "The data source did not honor the requested byte range.";
  else if (!options.range && response.status === 206) failure = "The data source returned an incomplete file.";
  else if (options.range && response.headers.has("content-range")) {
    const match = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/u.exec(response.headers.get("content-range") ?? "");
    if (!match || Number(match[1]) !== options.range.start || Number(match[2]) < options.range.start
      || (options.range.end !== undefined && Number(match[2]) > options.range.end)) {
      failure = "The data source returned a different byte range.";
    }
  }
  try {
    if (response.url) sourceUrl(response.url, "Redirected dataset URL");
    options.signal?.throwIfAborted();
    if (failure) throw new Error(failure);
    return response;
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
}

function directoryPath(url: URL): string {
  const path = decodeURIComponent(url.pathname);
  if (path.includes("\\") || path.split("/").includes("..") || /%(?:2e|2f|5c|25)/iu.test(path)) {
    throw new Error("Encoded directory traversal is not allowed.");
  }
  return path;
}

export function insideDatasetDirectory(url: URL, root: URL): boolean {
  return url.origin === root.origin && !url.username && !url.password && !url.search && !url.hash
    && directoryPath(url).startsWith(directoryPath(root));
}

export async function listDatasetDirectory(
  directory: DatasetAsset,
  signal?: AbortSignal,
  fetcher: Fetcher = fetch,
): Promise<DatasetAsset[]> {
  signal?.throwIfAborted();
  if (directory.kind !== "directory") throw new Error("This dataset asset is not a directory.");
  const current = new URL(sourceUrl(directory.url, "Dataset directory URL"));
  const root = new URL(sourceUrl(directory.directoryRoot ?? directory.url, "Dataset directory root"));
  if (!root.pathname.endsWith("/") || !current.pathname.endsWith("/") || !insideDatasetDirectory(current, root)) {
    throw new Error("Dataset directory is outside its original source boundary.");
  }
  const response = await detachFetcher(fetcher)(current, { mode: "cors", credentials: "omit", cache: "no-store", signal });
  if (!response.ok || response.type === "opaque") {
    await response.body?.cancel();
    throw new Error("Directory request failed with HTTP " + response.status + ".");
  }
  const base = response.url ? new URL(response.url) : current;
  if (!base.pathname.endsWith("/") || !insideDatasetDirectory(base, root)) {
    await response.body?.cancel();
    throw new Error("A dataset directory redirected outside its source boundary.");
  }
  const html = await readMetadata(response, signal);
  if (!/<(?:title|h1)>\s*Index of\b/iu.test(html)) {
    throw new Error("The source did not return a public directory listing.");
  }
  const result = new Map<string, DatasetAsset>();
  // shortcut: published HTTP directory listings use anchor hrefs, add a provider adapter for other listing formats.
  for (const match of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)) {
    const href = (match[1] ?? match[2] ?? match[3] ?? "").replaceAll("&amp;", "&");
    try {
      const url = new URL(href, base);
      if (url.href === base.href || !insideDatasetDirectory(url, root)
        || !directoryPath(url).startsWith(directoryPath(base))) continue;
      sourceUrl(url.href, "Directory entry URL");
      const nested = url.pathname.endsWith("/");
      const extension = /\.([a-z0-9]+)$/iu.exec(url.pathname)?.[1]?.toLowerCase() ?? "binary";
      const format = ({ nc: "netcdf", txt: "text", tab: "tsv" } as Record<string, string>)[extension] ?? extension;
      result.set(url.href, {
        ...directory, url: url.href, kind: nested ? "directory" : "file", directoryRoot: root.href,
        formats: nested ? directory.formats : [format],
        sha256: undefined,
      });
    } catch {
      // Ignore navigation, malformed URLs and entries outside the source subtree.
    }
  }
  return [...result.values()].sort((a, b) => a.url.localeCompare(b.url));
}
