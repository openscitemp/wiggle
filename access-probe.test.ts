import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadError, responseHead, transientProbeError } from "./access-probe.ts";

void test("curl probe uses final response headers and preserves the first data bytes", () => {
  const response = Buffer.from([
    "HTTP/2 302\r\nLocation: https://data.example.test/readings\r\n\r\n",
    "HTTP/2 103\r\nLink: </data>\r\n\r\n",
    "HTTP/2 200\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: text/html\r\n\r\n",
    '{"type":"FeatureCollection","features":[]}',
  ].join(""));
  assert.equal(responseHead(response.subarray(0, 30)), undefined);
  const head = responseHead(response);
  assert.equal(head?.status, 200);
  assert.equal(head.headers.get("access-control-allow-origin"), "*");
  assert.equal(payloadError("file", head.status, "text/html", response.subarray(head.bodyOffset)), undefined);
});

void test("payload checks reject HTML, provider errors, and misleading range responses", () => {
  assert.match(payloadError("file", 200, "", Buffer.from("<html>Login</html>")) ?? "", /HTML/u);
  assert.match(payloadError("json", 200, "", Buffer.from('{"error":"not available"}')) ?? "", /metadata/u);
  const tiff = Buffer.alloc(16);
  tiff.write("II*\0");
  assert.equal(payloadError("range", 206, "", tiff), undefined);
  assert.match(payloadError("range", 200, "", tiff) ?? "", /HTTP 200/u);
  assert.match(payloadError("range", 206, "", Buffer.concat([tiff, Buffer.from([0])])) ?? "", /Expected 16 bytes/u);
});

void test("verification retries transport and transient HTTP failures only", () => {
  for (const message of ["HTTP 429", "HTTP 502", "TypeError: Failed to fetch", "TimeoutError: signal timed out"]) {
    assert.equal(transientProbeError(message), true);
  }
  for (const message of ["HTTP 404", "Expected data, received HTML", "Missing TIFF header"]) {
    assert.equal(transientProbeError(message), false);
  }
});
