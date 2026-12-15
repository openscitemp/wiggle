import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import { record, text } from "../common/validation.ts";
import { FieldError } from "../fields/protocols.ts";
import { readBoundedResponse } from "../fields/sources.ts";

const FORMATS = ["geotiff", "netcdf", "geojson", "json", "csv", "tsv", "png", "jpeg", "miniseed"] as const;
export type CatalogFormat = typeof FORMATS[number];

export interface CatalogSource {
  categories: string[][];
  citationUrl: string;
  description: string;
  family: string;
  format: CatalogFormat;
  id: string;
  institution: string;
  name: string;
  url: string;
}

export interface SourceCatalog {
  sources: CatalogSource[];
}

function publicUrl(value: unknown, label: string): string {
  const href = text(value, label);
  const url = new URL(href);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(`${label} must be an HTTPS URL without embedded credentials.`);
  }
  return href;
}

export function parseSourceCatalog(value: unknown): SourceCatalog {
  const catalog = record(value, "Source catalog");
  if (!Array.isArray(catalog.sources)) throw new Error("Source catalog sources must be an array.");
  const ids = new Set<string>();
  const families = new Set<string>();
  const sources = catalog.sources.map((entry, index): CatalogSource => {
    const source = record(entry, `Source ${index}`);
    const id = text(source.id, "Source id");
    const institution = text(source.institution, "Source institution");
    const family = text(source.family, "Source family");
    const pair = JSON.stringify([institution, family]);
    if (ids.has(id) || families.has(pair)) throw new Error("Source ids and institution/family pairs must be unique.");
    ids.add(id);
    families.add(pair);
    const format = text(source.format, "Source format");
    if (!FORMATS.some(candidate => candidate === format)) throw new Error(`Unsupported source format ${format}.`);
    if (!Array.isArray(source.categories) || source.categories.length === 0) {
      throw new Error("Source categories must contain category paths.");
    }
    const categories = source.categories.map((path: unknown): string[] => {
      if (!Array.isArray(path) || path.length === 0) throw new Error("A category path must not be empty.");
      return path.map((part: unknown) => text(part, "Category name"));
    });
    return {
      id, institution, family, categories, format: format as CatalogFormat,
      name: text(source.name, "Source name"),
      citationUrl: publicUrl(source.citationUrl, "Source citation URL"),
      description: text(source.description, "Source description"),
      url: publicUrl(source.url, "Source data URL"),
    };
  });
  return { sources };
}

async function request(url: URL | string, fetcher: Fetcher, signal?: AbortSignal): Promise<Response> {
  signal?.throwIfAborted();
  const response = await fetcher(url, { cache: "no-store", credentials: "omit", mode: "cors", signal });
  if (!response.ok || response.type === "opaque") {
    throw new FieldError("transport", `Public source ${String(url)} returned HTTP ${response.status}.`);
  }
  return response;
}

export async function loadSourceCatalog(url: URL, fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<SourceCatalog> {
  const response = await request(url, detachFetcher(fetcher), signal);
  const bytes = await readBoundedResponse(response);
  return parseSourceCatalog(JSON.parse(new TextDecoder().decode(bytes)));
}

function validateBytes(format: CatalogFormat, bytes: Uint8Array): void {
  let valid = false;
  switch (format) {
    case "geotiff":
      valid = bytes[0] === 0x49 && bytes[1] === 0x49 && (bytes[2] === 42 || bytes[2] === 43) && bytes[3] === 0
        || bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && (bytes[3] === 42 || bytes[3] === 43);
      break;
    case "netcdf":
      valid = bytes[0] === 0x43 && bytes[1] === 0x44 && bytes[2] === 0x46
        || bytes[0] === 0x89 && bytes[1] === 0x48 && bytes[2] === 0x44 && bytes[3] === 0x46;
      break;
    case "png":
      valid = [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value);
      break;
    case "jpeg":
      valid = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
      break;
    case "miniseed":
      valid = bytes.length >= 48 && /^\d{6}[DRQM]/u.test(new TextDecoder().decode(bytes.subarray(0, 7)));
      break;
    case "json":
    case "geojson": {
      const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
      const root = Array.isArray(payload) ? payload : record(payload, "Source JSON");
      valid = Array.isArray(root) || root.error === undefined;
      if (format === "geojson") {
        const collection = record(root, "Source GeoJSON");
        valid = valid && collection.type === "FeatureCollection" && Array.isArray(collection.features);
      }
      break;
    }
    case "csv":
    case "tsv": {
      const body = new TextDecoder().decode(bytes).trim();
      valid = body.length > 0 && !body.startsWith("<") && body.includes("\n")
        && body.includes(format === "csv" ? "," : "\t");
      break;
    }
  }
  if (!valid) throw new FieldError("decode", `The source did not return the declared ${format} data.`);
}

export async function readCatalogSource(
  source: CatalogSource, fetcher: Fetcher = fetch, signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await request(source.url, detachFetcher(fetcher), signal);
  const bytes = await readBoundedResponse(response);
  signal?.throwIfAborted();
  validateBytes(source.format, bytes);
  return bytes;
}
