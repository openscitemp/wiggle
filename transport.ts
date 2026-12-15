import { publicUrl } from "./catalog.ts";

export async function responseFor(url: string, signal: AbortSignal, headers?: HeadersInit): Promise<Response> {
  return fetch(publicUrl(url), { signal, credentials: "omit", cache: "no-store", headers });
}

export async function bodyBytes(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing data response body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (!response.ok) throw new Error("Data request returned HTTP " + response.status);
    if (Number(response.headers.get("content-length")) > limit) throw new RangeError("Data exceeds the byte budget.");
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new RangeError("Data exceeds the byte budget.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function readRange(url: string, first: number, last: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const size = last - first + 1;
  if (![first, last, size].every(Number.isSafeInteger) || first < 0 || size < 1 || size > 16 * 1024 * 1024) {
    throw new RangeError("Invalid or oversized data range.");
  }
  const response = await responseFor(url, signal, { Range: `bytes=${first}-${last}` });
  const contentRange = response.headers.get("content-range");
  if (response.status !== 206 || contentRange && !contentRange.startsWith(`bytes ${first}-${last}/`)) {
    await response.body?.cancel();
    throw new Error("Provider returned a different byte range.");
  }
  const bytes = await bodyBytes(response, size, signal);
  if (bytes.length !== size) throw new Error("Incomplete data range.");
  return bytes;
}
