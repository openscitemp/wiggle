import { optionalText, positiveInteger, record, text } from "../common/validation.ts";
import type {
  DatasetCategory, DatasetDefinition, DatasetDownload, DatasetIndex, DatasetSource, SourceMatch,
} from "./dataset-protocols.ts";

export function sourceUrl(value: unknown, label: string): string {
  const url = new URL(text(value, label));
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const referenceInfrastructure = url.hostname.includes("webodv")
    || url.hostname === "odv.awi.de" || url.hostname.endsWith(".odv.awi.de");
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) || url.username || url.password
    || referenceInfrastructure) {
    throw new Error(label + " must be an upstream HTTPS URL (or a local development URL).");
  }
  return url.href;
}

function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(label + " must be a non-empty array.");
  return value.map((item, index) => text(item, label + "[" + index + "]"));
}

function optionalStrings(value: unknown, label: string): string[] | undefined {
  return value === undefined ? undefined : Array.isArray(value) && value.length === 0 ? [] : strings(value, label);
}

function selection(value: unknown, label: string): Record<string, unknown> | undefined {
  return value === undefined ? undefined : record(value, label);
}

function identifier(value: unknown, label: string): string {
  const id = text(value, label);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) throw new Error(label + " must be a stable lowercase identifier.");
  return id;
}

function download(value: unknown): DatasetDownload {
  const item = record(value, "Dataset download");
  if (item.kind !== "file" && item.kind !== "directory") throw new Error("Dataset downloads must be files or directories.");
  if (item.access !== "open") throw new Error("Dataset downloads must allow anonymous access.");
  const match = text(item.version_match, "Download version_match");
  if (!["source_product", "source_series", "source_compilation", "component_source", "earlier_release"].includes(match)) {
    throw new Error("Unknown dataset source match.");
  }
  const url = sourceUrl(item.url, "Download URL");
  if (item.kind === "directory" && (!new URL(url).pathname.endsWith("/") || new URL(url).search || new URL(url).hash)) {
    throw new Error("Directory URLs must end with a slash and have no query or fragment.");
  }
  const sha256 = optionalText(item.sha256, "Download sha256");
  if (sha256 && !/^[a-f0-9]{64}$/u.test(sha256)) throw new Error("Invalid download SHA256.");
  return {
    url, kind: item.kind, access: "open", version_match: match as SourceMatch,
    formats: strings(item.formats, "Download formats"),
    variable: optionalText(item.variable, "Download variable"),
    selection: selection(item.selection, "Download selection"), sha256,
  };
}

function source(value: unknown): DatasetSource {
  const item = record(value, "Dataset source");
  if (item.role !== "origin" && item.role !== "archive" && item.role !== "mirror") throw new Error("Invalid source role.");
  if (!Array.isArray(item.downloads) || item.downloads.length === 0) throw new Error("A source needs downloads.");
  return {
    repository: text(item.repository, "Source repository"), role: item.role,
    information_urls: strings(item.information_urls, "Source information URLs")
      .map(url => sourceUrl(url, "Source information URL")),
    downloads: item.downloads.map(download),
    notes: optionalStrings(item.notes, "Source notes"),
    publication_dois: optionalStrings(item.publication_dois, "Source publication DOIs"),
  };
}

export function parseDatasets(value: unknown): DatasetDefinition[] {
  const manifest = record(value, "Dataset manifest");
  if (manifest.schema_version !== "1.0") throw new Error("Unsupported dataset manifest version.");
  if (!Array.isArray(manifest.datasets)) throw new Error("Dataset manifest needs a datasets array.");
  const ids = new Set<string>();
  return manifest.datasets.map(value => {
    const item = record(value, "Dataset");
    const id = identifier(item.id, "Dataset ID");
    if (ids.has(id)) throw new Error("Duplicate dataset " + id + ".");
    ids.add(id);
    if (!Array.isArray(item.categories) || item.categories.length === 0) throw new Error("A dataset needs category paths.");
    if (!Array.isArray(item.source_locations) || item.source_locations.length === 0) throw new Error("A dataset needs sources.");
    return {
      id, name: text(item.name, "Dataset name"), description: text(item.description, "Dataset description"),
      categories: item.categories.map(path => strings(path, "Dataset category path")),
      source_locations: item.source_locations.map(source),
      selection: selection(item.selection, "Dataset selection"),
    };
  });
}

export function parseDatasetIndex(value: unknown): DatasetIndex {
  const index = record(value, "Dataset catalog index");
  if (index.schema_version !== "1.0") throw new Error("Unsupported dataset catalog version.");
  if (!Array.isArray(index.categories) || index.categories.length === 0) throw new Error("A dataset catalog needs categories.");
  const ids = new Set<string>();
  const categories: DatasetCategory[] = index.categories.map(value => {
    const category = record(value, "Dataset catalog category");
    const id = identifier(category.id, "Category ID");
    if (ids.has(id)) throw new Error("Duplicate dataset category " + id + ".");
    ids.add(id);
    return {
      id, name: text(category.name, "Category name"), url: text(category.url, "Category URL"),
      dataset_count: positiveInteger(category.dataset_count, "Category dataset count"),
    };
  });
  const count = positiveInteger(index.dataset_count, "Catalog dataset count");
  if (categories.reduce((sum, category) => sum + category.dataset_count, 0) !== count) {
    throw new Error("Category counts do not match the dataset catalog.");
  }
  return { schema_version: "1.0", dataset_count: count, categories };
}
