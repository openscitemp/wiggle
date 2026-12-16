import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { parseContentRange } from "../../src/common/http.ts";
import {
    checkMetadata,
    checkPrefix,
    limits,
    origin,
    requestTimeout,
    statusFailure,
    type Failure,
    type Prober,
} from "./probe.ts";

const headerLimit = 64 * 1024;
const userAgent =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

type Range = { size: number; total: number };
type MetadataRequest = { kind: "head" } | { kind: "get-headers" };
type RequestMode = MetadataRequest | { kind: "prefix"; range: Range };
type CurlFailure = Failure & { code?: "missing-origin" };
type CurlResult =
    | { failure: CurlFailure; bytesConsumed: number }
    | { headers: Headers; body: Buffer; bytesConsumed: number };
let rangeLimitSupported: Promise<boolean> | undefined;

export function responseHead(
    bytes: Buffer,
): { status: number; headers: Headers; bodyOffset: number } | undefined {
    let offset = 0;

    while (offset < bytes.length) {
        const end = bytes.indexOf("\r\n\r\n", offset);
        if (end < 0 || end + 4 > headerLimit) return;
        const [line = "", ...metadata] = bytes
            .toString("latin1", offset, end)
            .split("\r\n");

        const match = /^HTTP\/\S+ (\d{3})\b/u.exec(line);
        if (!match) throw new Error("Invalid curl response headers");
        const status = Number(match[1]);
        offset = end + 4;

        if (status >= 200) {
            return {
                status,
                headers: parseHeaders(metadata),
                bodyOffset: offset,
            };
        }
    }

    return undefined;
}

function parseHeaders(lines: readonly string[]): Headers {
    const headers = new Headers();

    for (const line of lines) {
        const separator = line.indexOf(":");
        if (separator > 0)
            headers.append(
                line.slice(0, separator),
                line.slice(separator + 1).trim(),
            );
    }

    return headers;
}

function requestMethod(mode: RequestMode): "HEAD" | "GET" {
    return mode.kind === "head" ? "HEAD" : "GET";
}

async function request(
    url: string,
    deadlineMs: number,
    mode: RequestMode,
): Promise<CurlResult> {
    const child = spawn(
        "curl",
        [
            "--disable",
            "--globoff",
            "--silent",
            "--show-error",
            "--no-buffer",
            "--proto",
            "=https",
            "--suppress-connect-headers",
            "--max-time",
            String(deadlineMs / 1000),
            "--user-agent",
            userAgent,
            "--header",
            "Accept: */*",
            "--header",
            `Origin: ${origin}`,
            "--header",
            "Accept-Encoding: identity",
            "--referer",
            `${origin}/`,
            ...(mode.kind === "prefix"
                ? [
                      "--include",
                      "--range",
                      `0-${mode.range.size - 1}`,
                      "--max-filesize",
                      String(mode.range.size),
                  ]
                : mode.kind === "head"
                  ? ["--head"]
                  : ["--head", "--request", "GET"]),
            "--",
            url,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
    );

    const exit = new Promise<{ code: number | null } | { error: Error }>(
        (resolve) => {
            child.once("close", (code) => resolve({ code }));
            child.once("error", (error) => resolve({ error }));
        },
    );

    let diagnostic = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        diagnostic = (diagnostic + chunk).slice(0, 512);
    });
    const result = await captureResponse(child.stdout, mode);
    if (result.stopped && child.exitCode === null) child.kill();
    const outcome = await exit;
    if ("error" in outcome) throw outcome.error;

    return curlResult(result, outcome.code, diagnostic, deadlineMs);
}

type Capture = {
    bytes: Buffer;
    bytesConsumed: number;
    stopped: boolean;
    head: ReturnType<typeof responseHead>;
    failure: CurlFailure | undefined;
};

async function captureResponse(
    chunks: AsyncIterable<unknown>,
    mode: RequestMode,
): Promise<Capture> {
    const cap = mode.kind === "prefix" ? mode.range.size + 1 : 0;
    const bytes = Buffer.alloc(headerLimit + cap);
    let length = 0;
    let head: ReturnType<typeof responseHead>;
    let failure: CurlFailure | undefined;
    let stopped = false;

    try {
        for await (const chunk of chunks) {
            length += copyChunk(chunk, bytes, length);

            if (!head) {
                head = responseHead(bytes.subarray(0, length));
                if (head) failure = rejectedHead(head, mode);
            }

            stopped = stopReading(head, length, cap, failure);
            if (stopped) break;
        }
    } catch (error) {
        stopped = true;
        failure = { reason: String(error) };
    }

    return {
        bytes,
        head,
        bytesConsumed: bodyBytes(cap, head, length),
        stopped,
        failure,
    };
}

function copyChunk(chunk: unknown, bytes: Buffer, offset: number): number {
    if (!Buffer.isBuffer(chunk))
        throw new TypeError("curl output must be a byte stream");

    return chunk.copy(bytes, offset);
}

function bodyBytes(cap: number, head: Capture["head"], length: number): number {
    return cap && head ? length - head.bodyOffset : 0;
}

function stopReading(
    head: Capture["head"],
    length: number,
    cap: number,
    failure?: Failure,
): boolean {
    if (!head) return length >= headerLimit;

    return !!failure || cap === 0 || length >= head.bodyOffset + cap;
}

function rejectedHead(
    { status, headers }: NonNullable<Capture["head"]>,
    mode: RequestMode,
): CurlFailure | undefined {
    if (
        mode.kind !== "prefix" &&
        status >= 300 &&
        status < 400 &&
        headers.has("location")
    ) {
        return {
            reason: `HTTP ${status} redirect requires Chromium ${requestMethod(mode)}`,
        };
    }

    const failed = statusFailure(status, headers.get("retry-after"));
    if (failed) return failed;
    if (mode.kind === "prefix" && status !== 206)
        return { reason: `Range GET returned HTTP ${status}, expected 206` };

    return headerFailure(headers, mode);
}

function headerFailure(
    headers: Headers,
    mode: RequestMode,
): CurlFailure | undefined {
    const allowed = headers.get("access-control-allow-origin");
    if (allowed !== "*" && allowed !== origin)
        return {
            reason: "Missing compatible Access-Control-Allow-Origin",
            code: "missing-origin",
        };

    return mode.kind === "prefix"
        ? prefixHeaderFailure(headers, mode.range)
        : undefined;
}

function prefixHeaderFailure(
    headers: Headers,
    range: Range,
): Failure | undefined {
    const expected = `bytes 0-${range.size - 1}/${range.total}`;
    const actual = parseContentRange(headers.get("content-range"));

    if (
        actual?.first !== 0 ||
        actual.last !== range.size - 1 ||
        actual.total !== range.total ||
        !identity(headers)
    ) {
        return {
            reason: `Expected identity encoding and Content-Range ${expected}`,
        };
    }

    const exposed = (headers.get("access-control-expose-headers") ?? "")
        .split(",")
        .some((value) =>
            ["content-range", "*"].includes(value.trim().toLowerCase()),
        );

    if (!exposed)
        return { reason: "Content-Range is not exposed to browser reads" };

    return undefined;
}

function curlResult(
    { bytes, bytesConsumed, head, stopped, failure }: Capture,
    code: number | null,
    diagnostic: string,
    deadlineMs: number,
): CurlResult {
    if (failure) return { failure, bytesConsumed };

    if (!head || (!stopped && code !== 0)) {
        return {
            failure: curlFailure(
                code,
                deadlineMs,
                diagnostic,
                !head && stopped,
            ),
            bytesConsumed,
        };
    }

    return {
        headers: head.headers,
        body: bytes.subarray(head.bodyOffset, head.bodyOffset + bytesConsumed),
        bytesConsumed,
    };
}

function curlFailure(
    code: number | null,
    deadlineMs: number,
    diagnostic: string,
    oversized: boolean,
): Failure {
    if (code === 28) return requestTimeout(deadlineMs);

    return {
        reason: oversized
            ? "Response headers exceeded 64 KiB"
            : diagnostic.trim() || `curl exited with ${code}`,
        retryable:
            typeof code === "number" &&
            [5, 6, 7, 16, 18, 35, 52, 55, 56, 92].includes(code),
    };
}

function identity(headers: Headers): boolean {
    return (
        (headers.get("content-encoding") ?? "identity").toLowerCase() ===
        "identity"
    );
}

function requestFailure(result: CurlResult): Failure | undefined {
    return "failure" in result ? result.failure : undefined;
}

function shouldConfirmGet({ code, status }: CurlFailure): boolean {
    return code === "missing-origin" || status === 405 || status === 501;
}

function supportedCurl(deadlineMs: number): Promise<boolean> {
    // Streaming --max-filesize enforcement was added in curl 8.4.
    return (rangeLimitSupported ??= promisify(execFile)(
        "curl",
        ["--disable", "--version"],
        { timeout: deadlineMs },
    ).then(({ stdout }) => {
        const match = /^curl (\d+)\.(\d+)/u.exec(stdout);

        return (
            !!match &&
            (Number(match[1]) > 8 ||
                (Number(match[1]) === 8 && Number(match[2]) >= 4))
        );
    }));
}

async function prefixRange(
    size: number,
    headers: Headers,
    deadlineMs: number,
    method: "HEAD" | "GET",
): Promise<Range | Failure> {
    const total = contentLength(headers);
    if (!Number.isSafeInteger(total) || total <= size)
        return {
            reason: `Prefix skipped: ${method} size must be greater than ${size} bytes`,
        };

    if (
        !identity(headers) ||
        headers.get("accept-ranges")?.toLowerCase() !== "bytes"
    ) {
        return {
            reason: `Prefix skipped: ${method} must advertise identity encoding and byte ranges`,
        };
    }

    if (!(await supportedCurl(deadlineMs)))
        return { reason: "Prefix skipped: curl 8.4 or newer is required" };

    return { size, total };
}

function contentLength(headers: Headers): number {
    const length = headers.get("content-length") ?? "";

    return /^\d+$/u.test(length) ? Number(length) : NaN;
}

export const probeCurl: Prober = async (
    { kind, url },
    deadlineMs,
    send,
    reportPrefix,
) => {
    let mode: MetadataRequest = { kind: "head" };
    let metadata = await send(
        () => request(url, deadlineMs, mode),
        requestFailure,
    );

    // GET can work when HEAD is unsupported or omits CORS permission.
    if ("failure" in metadata && shouldConfirmGet(metadata.failure)) {
        mode = { kind: "get-headers" };
        metadata = await send(
            () => request(url, deadlineMs, mode),
            requestFailure,
        );

        if ("failure" in metadata) {
            return {
                ...metadata.failure,
                reason: `GET confirmation: ${metadata.failure.reason}`,
            };
        }
    }

    if ("failure" in metadata) return metadata.failure;
    const size = limits[kind];
    if (!size)
        return checkMetadata(
            kind,
            metadata.headers.get("content-type") ?? "",
            metadata.headers.get("content-length"),
        );

    const range = await prefixRange(
        size,
        metadata.headers,
        deadlineMs,
        requestMethod(mode),
    );

    if ("reason" in range) return range;

    return probePrefix(url, kind, deadlineMs, range, send, reportPrefix);
};

async function probePrefix(
    url: string,
    kind: Parameters<Prober>[0]["kind"],
    deadlineMs: number,
    range: Range,
    send: Parameters<Prober>[2],
    reportPrefix: Parameters<Prober>[3],
) {
    const started = performance.now();
    const result = await send(
        () => request(url, deadlineMs, { kind: "prefix", range }),
        requestFailure,
    );

    const failure =
        "failure" in result ? result.failure : checkPrefix(kind, result.body);

    reportPrefix?.({
        bytesConsumed: result.bytesConsumed,
        elapsedMs: Math.round(performance.now() - started),
        reason: failure?.reason,
    });

    return failure ? { ...failure, retryable: false } : undefined;
}
