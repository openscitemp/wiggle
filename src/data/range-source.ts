import { abortable, TaskPool } from "../common/task-pool.ts";
import { detachFetcher, type Fetcher } from "../common/fetch.ts";
import { ByteLruCache } from "../fields/memory.ts";
import { FieldError, MAX_LOCAL_FILE_BYTES } from "../fields/protocols.ts";
import { readBoundedResponse } from "../fields/sources.ts";

interface Slice { offset: number; length: number }
interface Block {
  pending: Promise<Uint8Array<ArrayBuffer>>;
  resolve: (value: Uint8Array<ArrayBuffer>) => void;
  reject: (error: unknown) => void;
  users: number;
  group?: { blocks: Block[]; controller: AbortController };
}

const BLOCK_BYTES = 256 * 1024;
const MAX_GROUP_BYTES = 4 * 1024 * 1024;
const network = new TaskPool(6);
const completeFiles = new ByteLruCache<RangeSource, Uint8Array<ArrayBuffer>>(MAX_LOCAL_FILE_BYTES);

/** Application-neutral, bounded byte I/O. In-flight bytes never depend on cache residency. */
export class RangeSource {
  private readonly cache = new ByteLruCache<number, Uint8Array<ArrayBuffer>>(2 * 1024 * 1024);
  private readonly blocks = new Map<number, Block>();
  private readonly lifetime = new AbortController();
  private readonly fetcher: Fetcher;
  private scheduled = false;
  private size: number | null = null;
  private fullFile = false;
  private fullRead?: { pending: Promise<Uint8Array<ArrayBuffer>>; controller: AbortController; users: number };
  openingSignal?: AbortSignal;

  constructor(readonly url: string, fetcher: Fetcher = fetch) { this.fetcher = detachFetcher(fetcher); }

  get fileSize(): number | null { return this.size; }

  async fetch(slices: Slice[], signal = this.openingSignal): Promise<ArrayBuffer[]> {
    const combined = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    combined.throwIfAborted();
    const complete = completeFiles.get(this) ?? (this.fullFile ? await this.reloadComplete(combined) : undefined);
    return Promise.all(slices.map(async ({ offset, length }) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
        || !Number.isSafeInteger(offset + length) || length > MAX_LOCAL_FILE_BYTES) {
        throw new FieldError("invalid-request", "Invalid or oversized scientific byte range.");
      }
      if (complete) return complete.slice(offset, offset + length).buffer;
      const end = this.size === null ? offset + length : Math.min(this.size, offset + length);
      if (end <= offset) return new ArrayBuffer(0);
      const first = Math.floor(offset / BLOCK_BYTES);
      const last = Math.floor((end - 1) / BLOCK_BYTES);
      const blocks = await Promise.all(Array.from({ length: last - first + 1 }, (_, index) => this.block(first + index, combined)));
      combined.throwIfAborted();
      const actualEnd = this.size === null ? end : Math.min(this.size, end);
      const result = new Uint8Array(Math.max(0, actualEnd - offset));
      for (let index = 0; index < blocks.length; index++) {
        const start = (first + index) * BLOCK_BYTES;
        const left = Math.max(offset, start);
        const right = Math.min(actualEnd, start + blocks[index].byteLength);
        if (right > left) result.set(blocks[index].subarray(left - start, right - start), left - offset);
      }
      return result.buffer;
    }));
  }

  async fetchSlice(slice: Slice, signal?: AbortSignal): Promise<Slice & { data: ArrayBuffer }> {
    return { ...slice, data: (await this.fetch([slice], signal))[0] };
  }

  close(): Promise<void> {
    this.lifetime.abort(new DOMException("Scientific byte source closed.", "AbortError"));
    for (const block of this.blocks.values()) {
      block.group?.controller.abort();
      block.reject(this.lifetime.signal.reason);
    }
    this.blocks.clear();
    this.cache.clear();
    completeFiles.delete(this);
    return Promise.resolve();
  }

  private async reloadComplete(signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    if (!this.fullRead || this.fullRead.controller.signal.aborted) {
      const controller = new AbortController();
      const combined = AbortSignal.any([this.lifetime.signal, controller.signal]);
      const pending = network.run(async () => {
        const response = await this.fetcher(this.url, { cache: "no-store", credentials: "omit", signal: combined });
        if (response.status !== 200) throw new FieldError("transport", "Scientific source did not return its complete file.");
        const bytes = await readBoundedResponse(response);
        combined.throwIfAborted();
        this.size = bytes.byteLength;
        completeFiles.set(this, bytes, bytes.byteLength);
        return bytes;
      }, combined);
      const read = this.fullRead = { pending, controller, users: 0 };
      void pending.finally(() => { if (this.fullRead === read) this.fullRead = undefined; }).catch(() => undefined);
    }
    const read = this.fullRead;
    read.users++;
    try { return await abortable(read.pending, signal); }
    finally { if (--read.users === 0) read.controller.abort(); }
  }

  private async block(index: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const cached = this.cache.get(index);
    if (cached) return cached;
    let block = this.blocks.get(index);
    if (block?.group?.controller.signal.aborted) {
      this.blocks.delete(index);
      block = undefined;
    }
    if (!block) {
      const pending = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
      block = { pending: pending.promise, resolve: pending.resolve, reject: pending.reject, users: 0 };
      this.blocks.set(index, block);
    }
    block.users++;
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.flush());
    }
    try { return await abortable(block.pending, signal); }
    finally {
      block.users--;
      const group = block.group;
      if (group?.blocks.every(block => block.users === 0)) group.controller.abort();
    }
  }

  private flush(): void {
    this.scheduled = false;
    const waiting = [...this.blocks].filter(([, block]) => !block.group).sort(([a], [b]) => a - b);
    let batch: [number, Block][] = [];
    const send = (): void => {
      if (!batch.length) return;
      const entries = batch;
      batch = [];
      const controller = new AbortController();
      const group = { blocks: entries.map(([, block]) => block), controller };
      for (const [, block] of entries) block.group = group;
      const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);
      void network.run(() => this.read(entries, signal), signal).catch((error: unknown) => {
        for (const [index, block] of entries) {
          if (this.blocks.get(index) === block) this.blocks.delete(index);
          block.reject(error);
        }
      });
    };
    for (const [index, block] of waiting) {
      if (block.users === 0) {
        this.blocks.delete(index);
        block.reject(new DOMException("Byte read cancelled before I/O.", "AbortError"));
        continue;
      }
      const previous = batch.at(-1)?.[0];
      if (previous !== undefined && (index !== previous + 1 || batch.length * BLOCK_BYTES >= MAX_GROUP_BYTES)) send();
      batch.push([index, block]);
    }
    send();
  }

  private async read(entries: [number, Block][], signal: AbortSignal): Promise<void> {
    const start = entries[0][0] * BLOCK_BYTES;
    const end = Math.min((entries.at(-1)![0] + 1) * BLOCK_BYTES, this.size ?? Infinity);
    const response = await this.fetcher(this.url, { cache: "no-store", credentials: "omit", signal,
      headers: { range: `bytes=${start}-${end - 1}` } });
    if (!response.ok) throw new FieldError("transport", `Scientific range read returned HTTP ${response.status}.`);
    const bytes = await readBoundedResponse(response, response.status === 206 ? MAX_GROUP_BYTES : MAX_LOCAL_FILE_BYTES);
    signal.throwIfAborted();
    let origin = start;
    if (response.status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
      if (!range || !range.slice(1).map(Number).every(Number.isSafeInteger)
        || Number(range[1]) !== start || Number(range[2]) + 1 !== Math.min(end, Number(range[3]))
        || Number(range[2]) - start + 1 !== bytes.byteLength || Number(range[3]) <= Number(range[2])) {
        throw new FieldError("transport", "Scientific source returned an invalid Content-Range.");
      }
      this.size = Number(range[3]);
    } else if (response.status === 200) {
      this.fullFile = true;
      completeFiles.set(this, bytes, bytes.byteLength);
      this.size = bytes.byteLength;
      origin = 0;
    } else throw new FieldError("transport", "Scientific source did not return a byte range or a complete file.");
    for (const [index, block] of entries) {
      const offset = index * BLOCK_BYTES - origin;
      const value = bytes.slice(offset, offset + BLOCK_BYTES);
      this.cache.set(index, value, value.byteLength);
      if (this.blocks.get(index) === block) this.blocks.delete(index);
      block.resolve(value);
    }
  }
}
