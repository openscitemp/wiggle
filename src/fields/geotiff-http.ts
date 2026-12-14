import { BaseClient, BaseResponse, fromCustomClient, type GeoTIFF } from "geotiff";
import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import { readBoundedResponse } from "./sources.ts";

class TiffResponse extends BaseResponse {
  constructor(private readonly response: Response) { super(); }
  get status(): number { return this.response.status; }
  getHeader(name: string): string | undefined { return this.response.headers.get(name) ?? undefined; }
  async getData(): Promise<ArrayBuffer> { return (await readBoundedResponse(this.response)).buffer; }
}

class TiffClient extends BaseClient {
  private readonly fetcher: Fetcher;
  constructor(url: string, fetcher: Fetcher) { super(url); this.fetcher = detachFetcher(fetcher); }
  async request(options: RequestInit = {}): Promise<BaseResponse> {
    return new TiffResponse(await this.fetcher(this.url, { ...options, cache: "no-store", credentials: "omit" }));
  }
}

export function openRemoteGeoTiff(url: string, fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<GeoTIFF> {
  return fromCustomClient(new TiffClient(url, fetcher), { allowFullFile: true, cacheSize: 32 }, signal);
}
