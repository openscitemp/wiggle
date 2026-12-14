import { FieldError, MAX_LOCAL_FILE_BYTES, type FieldSource } from "./protocols.ts";

export interface ByteSource {
  readonly name: string;
  readonly size: number;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  readAll(signal?: AbortSignal): Promise<Uint8Array>;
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
    return Promise.resolve(this.bytes.slice());
  }
}

class HttpByteSource implements ByteSource {
  private constructor(readonly name: string, readonly size: number) {}

  static async open(url: string, signal?: AbortSignal): Promise<HttpByteSource> {
    let response: Response;
    try {
      response = await fetch(url, { method: "HEAD", credentials: "omit", signal });
    } catch (error) {
      throw new FieldError("transport", `Scientific source could not be opened: ${String(error)}`);
    }
    if (!response.ok) throw new FieldError("transport", `Scientific source returned HTTP ${response.status}.`);
    const size = Number(response.headers.get("content-length"));
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new FieldError("transport", "Scientific source does not publish a valid Content-Length.");
    }
    return new HttpByteSource(response.url || url, size);
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    validateRange(this.size, offset, length);
    if (length === 0) return new Uint8Array();
    const response = await fetch(this.name, {
      credentials: "omit",
      headers: { range: `bytes=${offset}-${offset + length - 1}` },
      signal,
    });
    if (response.status !== 206) throw new FieldError("transport", "Scientific source does not honor byte ranges.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== length) throw new FieldError("transport", "Scientific source returned a short byte range.");
    return bytes;
  }

  async readAll(signal?: AbortSignal): Promise<Uint8Array> {
    if (this.size > MAX_LOCAL_FILE_BYTES) {
      throw new FieldError("size-limit", "A complete scientific download may not exceed 100 MB; use a chunked or ranged source.");
    }
    const response = await fetch(this.name, { credentials: "omit", signal });
    if (!response.ok) throw new FieldError("transport", `Scientific source returned HTTP ${response.status}.`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== this.size) throw new FieldError("transport", "Scientific source changed size while loading.");
    return bytes;
  }
}

export async function openByteSource(source: FieldSource, signal?: AbortSignal): Promise<ByteSource> {
  signal?.throwIfAborted();
  return source.kind === "file"
    ? new MemoryByteSource(source.name, new Uint8Array(source.bytes))
    : HttpByteSource.open(source.url, signal);
}
