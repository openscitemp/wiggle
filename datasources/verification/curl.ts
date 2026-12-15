import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { checkMetadata, checkPrefix, limits, origin, requestTimeout, statusFailure, type Failure, type Prober } from "./probe.ts";

const headerLimit = 64 * 1024;
const userAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
type Range = { size: number; total: number };
type CurlResult = { failure: Failure; bytesConsumed: number } | { headers: Headers; body: Buffer; bytesConsumed: number };
let rangeLimitSupported: Promise<boolean> | undefined;

export function responseHead(bytes: Buffer): { status: number; headers: Headers; bodyOffset: number } | undefined {
  let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf("\r\n\r\n", offset);
    if (end < 0 || end + 4 > headerLimit) return;
    const [line, ...metadata] = bytes.toString("latin1", offset, end).split("\r\n");
    const match = /^HTTP\/\S+ (\d{3})\b/u.exec(line);
    if (!match) throw new Error("Invalid curl response headers");
    const status = Number(match[1]);
    const headers = new Headers();
    for (const line of metadata) {
      const separator = line.indexOf(":");
      if (separator > 0) headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
    }
    offset = end + 4;
    if (status >= 200) {
      return { status, headers, bodyOffset: offset };
    }
  }
}

async function request(url: string, deadlineMs: number, range?: Range): Promise<CurlResult> {
  const child = spawn("curl", [
    "--disable", "--globoff", "--silent", "--show-error", "--no-buffer", "--proto", "=https", "--suppress-connect-headers",
    "--max-time", String(deadlineMs / 1000), "--user-agent", userAgent, "--header", "Accept: */*",
    "--header", `Origin: ${origin}`, "--header", "Accept-Encoding: identity", "--referer", `${origin}/`,
    ...(range ? ["--include", "--range", `0-${range.size - 1}`, "--max-filesize", String(range.size)] : ["--head"]), "--", url,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(child, "close").then(([code]) => ({ code, error: undefined }), error => ({ code: null, error }));
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(0, 512);
  });

  const cap = range ? range.size + 1 : 0;
  const bytes = Buffer.alloc(headerLimit + cap);
  let length = 0;
  let head: ReturnType<typeof responseHead>;
  let rejected: Failure | undefined;
  let stopped = false;
  try {
    for await (const chunk of child.stdout) {
      length += chunk.copy(bytes, length);
      if (!head) {
        head = responseHead(bytes.subarray(0, length));
        if (head) {
          rejected = statusFailure(head.status, head.headers.get("retry-after"));
          if (!range && head.status >= 300 && head.status < 400 && head.headers.has("location")) {
            rejected = { reason: `HTTP ${head.status} redirect requires Chromium HEAD` };
          }
          if (range && head.status !== 206) rejected ??= { reason: `Range GET returned HTTP ${head.status}, expected 206` };
          const allowed = head.headers.get("access-control-allow-origin");
          if (!rejected && allowed !== "*" && allowed !== origin) {
            rejected = { reason: "Missing compatible Access-Control-Allow-Origin" };
          }
          if (!rejected && range) {
            const expected = `bytes 0-${range.size - 1}/${range.total}`;
            if (head.headers.get("content-range") !== expected || !identity(head.headers)) {
              rejected = { reason: `Expected identity encoding and Content-Range ${expected}` };
            }
          }
        }
      }
      stopped = head ? !!rejected || !range || length >= head.bodyOffset + cap : length >= headerLimit;
      if (stopped) break;
    }
  } catch (error) {
    stopped = true;
    return { failure: { reason: String(error) }, bytesConsumed: range && head ? length - head.bodyOffset : 0 };
  } finally {
    if (stopped && child.exitCode === null) child.kill();
    const { error } = await exit;
    if (error) throw error;
  }

  const { code } = await exit;
  const bytesConsumed = range && head ? length - head.bodyOffset : 0;
  if (rejected) return { failure: rejected, bytesConsumed };
  if (!head || !stopped && code !== 0) {
    if (code === 28) return { failure: requestTimeout(deadlineMs), bytesConsumed };
    return {
      bytesConsumed,
      failure: {
        reason: !head && stopped ? "Response headers exceeded 64 KiB" : diagnostic.trim() || `curl exited with ${code}`,
        retryable: typeof code === "number" && [5, 6, 7, 16, 18, 35, 52, 55, 56, 92].includes(code),
      },
    };
  }
  return { headers: head.headers, body: bytes.subarray(head.bodyOffset, head.bodyOffset + bytesConsumed), bytesConsumed };
}

function identity(headers: Headers): boolean {
  return (headers.get("content-encoding") ?? "identity").toLowerCase() === "identity";
}

function requestFailure(result: CurlResult): Failure | undefined {
  return "failure" in result ? result.failure : undefined;
}

export const probeCurl: Prober = async ({ kind, url }, deadlineMs, send, reportPrefix) => {
  const head = await send(() => request(url, deadlineMs), requestFailure);
  if ("failure" in head) return head.failure;
  const size = limits[kind];
  if (!size) return checkMetadata(kind, head.headers.get("content-type") ?? "", head.headers.get("content-length"));

  const length = head.headers.get("content-length") ?? "";
  const total = /^\d+$/u.test(length) ? Number(length) : NaN;
  if (!Number.isSafeInteger(total) || total <= size) return { reason: `Prefix skipped: HEAD size must be greater than ${size} bytes` };
  if (!identity(head.headers) || head.headers.get("accept-ranges")?.toLowerCase() !== "bytes") {
    return { reason: "Prefix skipped: HEAD must advertise identity encoding and byte ranges" };
  }
  // Streaming --max-filesize enforcement was added in curl 8.4.
  rangeLimitSupported ??= promisify(execFile)("curl", ["--disable", "--version"], { timeout: deadlineMs }).then(({ stdout }) => {
    const match = /^curl (\d+)\.(\d+)/u.exec(stdout);
    return !!match && (Number(match[1]) > 8 || Number(match[1]) === 8 && Number(match[2]) >= 4);
  });
  if (!await rangeLimitSupported) return { reason: "Prefix skipped: curl 8.4 or newer is required" };

  const started = performance.now();
  const result = await send(() => request(url, deadlineMs, { size, total }), requestFailure);
  const failure = "failure" in result ? result.failure : checkPrefix(kind, result.body);
  reportPrefix?.({ bytesConsumed: result.bytesConsumed, elapsedMs: Math.round(performance.now() - started), reason: failure?.reason });
  if (failure) return { ...failure, retryable: false };
};
