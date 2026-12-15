import { GeoTIFF } from "geotiff";
import type { Fetcher } from "../common/fetch.ts";
import { RangeSource } from "../data/range-source.ts";

export async function openRemoteGeoTiff(url: string, fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<GeoTIFF> {
  const source = new RangeSource(url, fetcher);
  source.openingSignal = signal;
  try {
    const tiff = await GeoTIFF.fromSource(source, undefined, signal);
    await tiff.getImage();
    signal?.throwIfAborted();
    source.openingSignal = undefined;
    return tiff;
  } catch (error) { await source.close(); throw error; }
}
