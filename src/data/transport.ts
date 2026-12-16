import { DataError, resourceLimit } from "./protocol.ts";

function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

function retryDelay(response: Response): number {
  const value = response.headers.get("retry-after");
  if (value === null) return 250;
  if (/^\d+$/u.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 250;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function request(url: string, signal: AbortSignal, init: RequestInit, allowMissing = false): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal, credentials: "omit" });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TypeError) throw new DataError("network", "Datasource request failed. Check the connection and provider CORS policy.");
      throw error;
    }
    if (response.ok || (allowMissing && response.status === 404)) return response;
    discard(response);
    const wait = retryDelay(response);
    if (attempt || ![408, 425, 429, 500, 502, 503, 504].includes(response.status) || wait > 2_000) {
      throw new DataError("http", `Datasource returned HTTP ${response.status}.`);
    }
    await delay(wait, signal);
  }
}

export async function readBody(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get("content-length")) > limit) {
    discard(response);
    throw new DataError("byte-limit", `Datasource response exceeds ${limit} bytes.`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new DataError("unsupported-response", "Datasource returned an empty response body.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  let complete = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new DataError("byte-limit", `Datasource response exceeds ${limit} bytes.`);
      chunks.push(value);
    }
    signal.throwIfAborted();
    complete = true;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TypeError) throw new DataError("network", "Datasource response was interrupted.");
    throw error;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function jsonBytes(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const type = mediaType(response);
  if (response.status !== 200 || type === "application/problem+json"
    || (type !== "application/json" && !/^[^\s/]+\/[^\s/]+\+json$/u.test(type))) {
    discard(response);
    throw new DataError("unsupported-response", "Datasource must return a complete JSON response.");
  }
  return readBody(response, limit, signal);
}

export function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function mediaType(response: Response): string {
  return response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
}

async function readByteRange(url: string, first: number, last: number, signal: AbortSignal, expectedTotal?: number) {
  const length = last - first + 1;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || length < 1 || length > resourceLimit) {
    throw new DataError("invalid-selection", `Select a byte range of at most ${resourceLimit} bytes.`);
  }
  const response = await request(url, signal, { cache: "no-store", headers: { Range: `bytes=${first}-${last}` } });
  if (["text/html", "application/xhtml+xml", "application/problem+json"].includes(mediaType(response))) {
    discard(response);
    throw new DataError("unsupported-response", "Provider returned an error document instead of file bytes.");
  }
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") {
    discard(response);
    throw new DataError("unsupported-response", "Provider returned an encoded byte range.");
  }
  const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u.exec(response.headers.get("content-range") ?? "");
  const end = Number(range?.[2]);
  const total = range?.[3] === "*" ? undefined : Number(range?.[3]);
  if (response.status !== 206 || Number(range?.[1]) !== first || end !== last
    || (total !== undefined && (!Number.isSafeInteger(total) || total <= end))
    || (expectedTotal !== undefined && total !== expectedTotal)) {
    discard(response);
    throw new DataError("unsupported-response", "Provider must return HTTP 206 and expose the exact Content-Range.");
  }
  const bytes = await readBody(response, end - first + 1, signal);
  if (bytes.byteLength !== end - first + 1) throw new DataError("unsupported-response", "Provider returned an incomplete range.");
  return bytes;
}

export async function readRange(url: string, first: number, last: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  return readByteRange(url, first, last, signal);
}

export async function readProperPrefix(url: string, maxBytes: number, signal: AbortSignal) {
  const head = await request(url, signal, { method: "HEAD", cache: "no-store" });
  const size = Number(head.headers.get("content-length"));
  const encoding = head.headers.get("content-encoding");
  if (head.status !== 200 || !Number.isSafeInteger(size) || size < 2 || (encoding && encoding.toLowerCase() !== "identity")) {
    throw new DataError("unsupported-response", "Table preview requires a known uncompressed resource size.");
  }
  const length = Math.min(size - 1, maxBytes);
  return readByteRange(url, 0, length - 1, signal, size);
}
