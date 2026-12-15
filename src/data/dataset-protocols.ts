export type SourceMatch = "source_product" | "source_series" | "source_compilation"
  | "component_source" | "earlier_release";

export interface DatasetDownload {
  url: string;
  kind: "file" | "directory";
  formats: string[];
  access: "open";
  version_match: SourceMatch;
  variable?: string;
  selection?: Record<string, unknown>;
  sha256?: string;
}

export interface DatasetSource {
  repository: string;
  role: "origin" | "archive" | "mirror";
  information_urls: string[];
  downloads: DatasetDownload[];
  notes?: string[];
  publication_dois?: string[];
}

export interface DatasetDefinition {
  id: string;
  name: string;
  description: string;
  categories: string[][];
  source_locations: DatasetSource[];
  selection?: Record<string, unknown>;
}

export interface DatasetCategory {
  id: string;
  name: string;
  url: string;
  dataset_count: number;
}

export interface DatasetIndex {
  schema_version: "1.0";
  dataset_count: number;
  categories: DatasetCategory[];
}

export interface DatasetQuery {
  id?: string;
  text?: string;
  /** A prefix of a category path, such as ["ocean", "carbon"]. */
  category?: readonly string[];
  format?: string;
}

export interface DatasetAsset extends DatasetDownload {
  datasetId: string;
  repository: string;
  informationUrls: string[];
  notes: string[];
  /** Original directory boundary, retained when browsing nested directories. */
  directoryRoot?: string;
}

export interface DatasetReadOptions {
  signal?: AbortSignal;
  range?: { start: number; end?: number };
}
