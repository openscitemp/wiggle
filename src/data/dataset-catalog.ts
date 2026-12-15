import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import type { DataSourceClient } from "./protocols.ts";
import { insideDatasetDirectory, listDatasetDirectory, openDatasetAsset, readMetadata } from "./dataset-assets.ts";
import { parseDatasetIndex, parseDatasets, sourceUrl } from "./dataset-manifest.ts";
import type {
  DatasetAsset, DatasetCategory, DatasetDefinition, DatasetQuery, DatasetReadOptions,
} from "./dataset-protocols.ts";

export interface DatasetCatalogOptions {
  fetcher?: Fetcher;
  signal?: AbortSignal;
}

export class DatasetCatalog implements DataSourceClient<DatasetQuery, DatasetAsset> {
  private readonly fetcher: Fetcher;
  private readonly searchText: Map<string, string>;

  private constructor(
    readonly datasets: readonly DatasetDefinition[],
    readonly categories: readonly DatasetCategory[],
    fetcher: Fetcher,
  ) {
    this.fetcher = detachFetcher(fetcher);
    this.searchText = new Map(datasets.map(dataset => [dataset.id, [
      dataset.id, dataset.name, dataset.description, ...dataset.categories.flat(),
      ...dataset.source_locations.flatMap(source => [source.repository,
        ...source.downloads.flatMap(asset => [...asset.formats, asset.variable ?? ""])]),
    ].join(" ").normalize("NFKC").toLowerCase()]));
  }

  static async load(url: URL, options: DatasetCatalogOptions = {}): Promise<DatasetCatalog> {
    const fetcher = detachFetcher(options.fetcher ?? fetch);
    const json = async (href: URL): Promise<unknown> => {
      options.signal?.throwIfAborted();
      const response = await fetcher(sourceUrl(href.href, "Dataset manifest URL"), {
        mode: "cors", credentials: "omit", cache: "no-cache", signal: options.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Dataset manifest request failed with HTTP " + response.status + ".");
      }
      return JSON.parse(await readMetadata(response, options.signal)) as unknown;
    };
    const index = parseDatasetIndex(await json(url));
    const directory = new URL("./", url);
    const groups = await Promise.all(index.categories.map(async category => {
      const href = new URL(category.url, url);
      if (!insideDatasetDirectory(href, directory)) {
        throw new Error("Dataset category manifest is outside the catalog directory.");
      }
      const datasets = parseDatasets(await json(href));
      if (datasets.length !== category.dataset_count
        || datasets.some(dataset => !dataset.categories.some(path => path[0] === category.id))) {
        throw new Error("Dataset category contents do not match the catalog index.");
      }
      return datasets;
    }));
    const datasets = groups.flat();
    if (new Set(datasets.map(dataset => dataset.id)).size !== index.dataset_count) {
      throw new Error("Dataset catalog contains duplicate or missing dataset IDs.");
    }
    options.signal?.throwIfAborted();
    return new DatasetCatalog(datasets, index.categories, fetcher);
  }

  search(query: DatasetQuery = {}): DatasetDefinition[] {
    const words = (query.text ?? "").normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean);
    return this.datasets.filter(dataset =>
      (query.id === undefined || dataset.id === query.id)
      && (query.category === undefined || dataset.categories.some(path =>
        query.category?.every((part, index) => path[index] === part)))
      && (query.format === undefined || dataset.source_locations.some(source =>
        source.downloads.some(download => download.formats.includes(query.format ?? ""))))
      && words.every(word => this.searchText.get(dataset.id)?.includes(word)));
  }

  assetsFor(query: DatasetQuery = {}, signal?: AbortSignal): Promise<DatasetAsset[]> {
    return Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return this.search(query).flatMap(dataset => dataset.source_locations.flatMap(source =>
        source.downloads.filter(download => query.format === undefined || download.formats.includes(query.format))
          .map(download => ({
            ...download, datasetId: dataset.id, repository: source.repository,
            informationUrls: source.information_urls, notes: source.notes ?? [],
            directoryRoot: download.kind === "directory" ? download.url : undefined,
          }))));
    });
  }

  async firstAssetFor(query: DatasetQuery = {}, signal?: AbortSignal): Promise<DatasetAsset | undefined> {
    return (await this.assetsFor(query, signal))[0];
  }

  open(asset: DatasetAsset, options?: DatasetReadOptions): Promise<Response> {
    return openDatasetAsset(asset, options, this.fetcher);
  }

  listDirectory(asset: DatasetAsset, signal?: AbortSignal): Promise<DatasetAsset[]> {
    return listDatasetDirectory(asset, signal, this.fetcher);
  }
}
