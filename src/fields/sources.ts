import { FieldError, MAX_LOCAL_FILE_BYTES, type ExternalFieldSource } from "./protocols.ts";

export interface ByteSource {
  readonly name: string;
  readonly size: number;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  readAll(signal?: AbortSignal): Promise<Uint8Array>;
}

export async function readBoundedResponse(
  response: Response, limit = MAX_LOCAL_FILE_BYTES, label = "Scientific source",
): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = (): FieldError => new FieldError("size-limit",
    `${label} exceeds ${limit === MAX_LOCAL_FILE_BYTES ? "100 MB" : `${limit.toLocaleString("en")} bytes`}.`);
  const header = response.headers.get("content-length");
  const declared = header === null ? Number.NaN : Number(header);
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw tooLarge();
    return bytes;
  }
  const reader = response.body.getReader();
  // CORS can hide Content-Encoding while Content-Length still describes compressed bytes.
  const buffer = response.type !== "cors" && Number.isSafeInteger(declared) && declared >= 0 && !response.headers.has("content-encoding")
    ? new Uint8Array(declared) : undefined;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) throw tooLarge();
      if (buffer) {
        if (length > buffer.byteLength) throw new FieldError("transport", `${label} exceeded its declared Content-Length.`);
        buffer.set(next.value, length - next.value.byteLength);
      } else chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (buffer) {
    if (length !== buffer.byteLength) throw new FieldError("transport", `${label} ended before its declared Content-Length.`);
    return buffer;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function validateRange(size: number, offset: number, length: number): void {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > size) {
    throw new FieldError("invalid-request", "The requested byte range is outside the source.");
  }
}

class MemoryByteSource implements ByteSource {
  readonly size: number;

  constructor(readonly name: string, private readonly bytes: Uint8Array) {
    this.size = bytes.byteLength;
    if (this.size > MAX_LOCAL_FILE_BYTES) throw new FieldError("size-limit", "Local scientific files may not exceed 100 MB.");
  }

  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    validateRange(this.size, offset, length);
    return Promise.resolve(this.bytes.slice(offset, offset + length));
  }

  readAll(signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    return Promise.resolve(this.bytes);
  }
}

class HttpByteSource implements ByteSource {
  private complete?: Uint8Array;

  private constructor(readonly name: string, readonly size: number, private ranges: boolean, complete?: Uint8Array) {
    this.complete = complete;
  }

  static async open(url: string, signal?: AbortSignal): Promise<HttpByteSource> {
    try {
      const response = await fetch(url, { method: "HEAD", cache: "no-store", credentials: "omit", signal });
      const header = response.headers.get("content-length");
      const size = header === null ? Number.NaN : Number(header);
      if (response.ok && Number.isSafeInteger(size) && size >= 0 && !response.headers.has("content-encoding")) {
        return new HttpByteSource(response.url || url, size, true);
      }
    } catch {
      signal?.throwIfAborted();
    }
    let response: Response;
    try {
      response = await fetch(url, { cache: "no-store", credentials: "omit", headers: { range: "bytes=0-0" }, signal });
    } catch (error) {
      throw new FieldError("transport", `Scientific source could not be opened: ${String(error)}`);
    }
    if (!response.ok) throw new FieldError("transport", `Scientific source returned HTTP ${response.status}.`);
    if (response.status === 206) {
      const match = /^bytes 0-0\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
      await response.body?.cancel();
      const size = Number(match?.[1]);
      if (!Number.isSafeInteger(size) || size < 1) {
        throw new FieldError("transport", "Scientific source returned an invalid Content-Range.");
      }
      return new HttpByteSource(response.url || url, size, true);
    }
    const complete = await readBoundedResponse(response);
    return new HttpByteSource(response.url || url, complete.byteLength, false, complete);
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    validateRange(this.size, offset, length);
    if (length === 0) return new Uint8Array();
    if (!this.ranges) return (await this.full(signal)).slice(offset, offset + length);
    const response = await fetch(this.name, {
      cache: "no-store",
      credentials: "omit",
      headers: { range: `bytes=${offset}-${offset + length - 1}` },
      signal,
    });
    if (response.status === 200 && this.size <= MAX_LOCAL_FILE_BYTES) {
      this.complete = await readBoundedResponse(response);
      if (this.complete.byteLength !== this.size) throw new FieldError("transport", "Scientific source changed size while loading.");
      this.ranges = false;
      return this.complete.slice(offset, offset + length);
    }
    if (response.status !== 206) throw new FieldError("transport", "Scientific source does not honor byte ranges.");
    const bytes = await readBoundedResponse(response, length, "Scientific byte range");
    if (bytes.byteLength !== length) throw new FieldError("transport", "Scientific source returned a short byte range.");
    return bytes;
  }

  async readAll(signal?: AbortSignal): Promise<Uint8Array> {
    if (this.size > MAX_LOCAL_FILE_BYTES) {
      throw new FieldError("size-limit", "A complete scientific download may not exceed 100 MB; use a chunked or ranged source.");
    }
    return this.full(signal);
  }

  private async full(signal?: AbortSignal): Promise<Uint8Array> {
    if (this.complete) return this.complete;
    const response = await fetch(this.name, { cache: "no-store", credentials: "omit", signal });
    if (!response.ok) throw new FieldError("transport", `Scientific source returned HTTP ${response.status}.`);
    const bytes = await readBoundedResponse(response);
    if (bytes.byteLength !== this.size) throw new FieldError("transport", "Scientific source changed size while loading.");
    return this.complete = bytes;
  }
}

export async function openByteSource(source: ExternalFieldSource, signal?: AbortSignal): Promise<ByteSource> {
  signal?.throwIfAborted();
  return source.kind === "file"
    ? new MemoryByteSource(source.name, new Uint8Array(source.bytes))
    : HttpByteSource.open(source.url, signal);
}
