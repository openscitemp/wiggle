import assert from "node:assert/strict";
import { test } from "vitest";
import { RangeSource } from "../src/data/range-source.ts";

void test("coalesced raster reads larger than the cache are fetched once and keep their in-flight bytes", async () => {
  const size = 4 * 1024 * 1024;
  let requests = 0;
  const source = new RangeSource("https://example.test/large.tif", (_url, options) => {
    requests++;
    assert.equal(new Headers(options?.headers).get("range"), `bytes=0-${size - 1}`);
    return Promise.resolve(new Response(new Uint8Array(size).fill(42), {
      status: 206, headers: { "content-range": `bytes 0-${size - 1}/${size}` },
    }));
  });
  const signal = new AbortController().signal;
  const slices = await Promise.all(Array.from({ length: 64 }, (_, index) => source.fetch([{ offset: index * 65536, length: 1024 }], signal)));
  assert.equal(requests, 1, "evicted in-flight blocks must not trigger retries");
  assert.ok(slices.every(([slice]) => new Uint8Array(slice).every(value => value === 42)));
  assert.equal(source.fileSize, size);
  await source.close();
});

void test("byte range cancellation belongs to each consumer and closing cancels the source", async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let networkSignal: AbortSignal | null | undefined;
  const source = new RangeSource("https://example.test/shared.tif", async (_url, options) => {
    networkSignal = options?.signal;
    entered.resolve();
    await gate.promise;
    return new Response(new Uint8Array(1024).fill(7), { status: 206, headers: { "content-range": "bytes 0-1023/1024" } });
  });
  const controller = new AbortController();
  const first = source.fetch([{ offset: 0, length: 1024 }], controller.signal);
  const second = source.fetch([{ offset: 0, length: 1024 }]);
  await entered.promise;
  const cancelled = assert.rejects(first, /superseded/u);
  controller.abort(new Error("superseded"));
  await cancelled;
  assert.equal(networkSignal?.aborted, false);
  gate.resolve();
  assert.ok(new Uint8Array((await second)[0]).every(value => value === 7));
  await source.close();
  await assert.rejects(source.fetch([{ offset: 0, length: 1 }]), /closed/u);
});

void test("a malformed range cannot become silently zero-filled raster data", async () => {
  const source = new RangeSource("https://example.test/broken.tif", () => Promise.resolve(new Response(new Uint8Array(10), {
    status: 206, headers: { "content-range": "bytes 0-99/100" },
  })));
  await assert.rejects(source.fetch([{ offset: 0, length: 10 }]), /Content-Range/u);
  await source.close();
});

void test("a source that ignores ranges is read once and shares its bounded complete file", async () => {
  let requests = 0;
  const source = new RangeSource("https://example.test/whole.tif", () => {
    requests++;
    return Promise.resolve(new Response(Uint8Array.from({ length: 1024 }, (_, index) => index % 256)));
  });
  assert.equal(new Uint8Array((await source.fetch([{ offset: 0, length: 10 }]))[0])[9], 9);
  const reads = await Promise.all(Array.from({ length: 32 }, (_, offset) => source.fetch([{ offset, length: 10 }])));
  assert.equal(requests, 1);
  assert.ok(reads.every(([value], index) => new Uint8Array(value)[0] === index));
  await source.close();
});
