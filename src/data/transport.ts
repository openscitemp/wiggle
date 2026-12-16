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
            // AbortController permits callers to supply any rejection reason.
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            reject(signal.reason);
        }

        signal.addEventListener("abort", cancel, { once: true });
    });
}

function networkFailure(
    error: unknown,
    signal: AbortSignal,
    message: string,
): never {
    signal.throwIfAborted();
    if (error instanceof TypeError) throw new DataError("network", message);
    throw error;
}

function retryable(response: Response, attempt: number, wait: number): boolean {
    return (
        attempt === 0 &&
        [408, 425, 429, 500, 502, 503, 504].includes(response.status) &&
        wait <= 2_000
    );
}

export async function request(
    url: string,
    signal: AbortSignal,
    init: RequestInit,
    allowMissing = false,
): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        let response: Response;

        try {
            response = await fetch(url, {
                ...init,
                signal,
                credentials: "omit",
            });
        } catch (error) {
            networkFailure(
                error,
                signal,
                "Datasource request failed. Check the connection and provider CORS policy.",
            );
        }

        if (response.ok || (allowMissing && response.status === 404))
            return response;
        discard(response);
        const wait = retryDelay(response);

        if (!retryable(response, attempt, wait)) {
            throw new DataError(
                "http",
                `Datasource returned HTTP ${response.status}.`,
            );
        }

        await delay(wait, signal);
    }
}

export async function readBody(
    response: Response,
    limit: number,
    signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
    if (Number(response.headers.get("content-length")) > limit) {
        discard(response);
        throw new DataError(
            "byte-limit",
            `Datasource response exceeds ${limit} bytes.`,
        );
    }

    const reader = response.body?.getReader();
    if (!reader)
        throw new DataError(
            "unsupported-response",
            "Datasource returned an empty response body.",
        );

    return readStream(reader, limit, signal);
}

async function readStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    limit: number,
    signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
    const chunks: Uint8Array[] = [];
    let length = 0;
    let complete = false;

    try {
        for (;;) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > limit)
                throw new DataError(
                    "byte-limit",
                    `Datasource response exceeds ${limit} bytes.`,
                );
            chunks.push(value);
        }

        signal.throwIfAborted();
        complete = true;
    } catch (error) {
        networkFailure(error, signal, "Datasource response was interrupted.");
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

export async function jsonBytes(
    response: Response,
    limit: number,
    signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
    const type = mediaType(response);

    if (
        response.status !== 200 ||
        type === "application/problem+json" ||
        (type !== "application/json" && !/^[^\s/]+\/[^\s/]+\+json$/u.test(type))
    ) {
        discard(response);
        throw new DataError(
            "unsupported-response",
            "Datasource must return a complete JSON response.",
        );
    }

    return readBody(response, limit, signal);
}

export function decodeJson(bytes: Uint8Array): unknown {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function mediaType(response: Response): string {
    const [type = ""] = (response.headers.get("content-type") ?? "").split(
        ";",
        1,
    );

    return type.trim().toLowerCase();
}

function validContentRange(
    response: Response,
    first: number,
    last: number,
    expectedTotal?: number,
): boolean {
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u.exec(
        response.headers.get("content-range") ?? "",
    );

    if (
        response.status !== 206 ||
        !range ||
        Number(range[1]) !== first ||
        Number(range[2]) !== last
    )
        return false;

    return validRangeTotal(range[3], last, expectedTotal);
}

function validRangeTotal(
    raw: string | undefined,
    last: number,
    expectedTotal?: number,
): boolean {
    if (raw === "*") return expectedTotal === undefined;
    const total = Number(raw);

    return (
        Number.isSafeInteger(total) &&
        total > last &&
        (expectedTotal === undefined || total === expectedTotal)
    );
}

function checkRangeResponse(
    response: Response,
    first: number,
    last: number,
    expectedTotal?: number,
) {
    if (
        [
            "text/html",
            "application/xhtml+xml",
            "application/problem+json",
        ].includes(mediaType(response))
    ) {
        discard(response);
        throw new DataError(
            "unsupported-response",
            "Provider returned an error document instead of file bytes.",
        );
    }

    const encoding = response.headers.get("content-encoding");

    if (encoding && encoding.toLowerCase() !== "identity") {
        discard(response);
        throw new DataError(
            "unsupported-response",
            "Provider returned an encoded byte range.",
        );
    }

    if (!validContentRange(response, first, last, expectedTotal)) {
        discard(response);
        throw new DataError(
            "unsupported-response",
            "Provider must return HTTP 206 and expose the exact Content-Range.",
        );
    }
}

async function readByteRange(
    url: string,
    first: number,
    last: number,
    signal: AbortSignal,
    expectedTotal?: number,
) {
    const length = last - first + 1;

    if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < 0 ||
        length < 1 ||
        length > resourceLimit
    ) {
        throw new DataError(
            "invalid-selection",
            `Select a byte range of at most ${resourceLimit} bytes.`,
        );
    }

    const response = await request(url, signal, {
        cache: "no-store",
        headers: { Range: `bytes=${first}-${last}` },
    });

    checkRangeResponse(response, first, last, expectedTotal);
    const bytes = await readBody(response, length, signal);
    if (bytes.byteLength !== length)
        throw new DataError(
            "unsupported-response",
            "Provider returned an incomplete range.",
        );

    return bytes;
}

export async function readRange(
    url: string,
    first: number,
    last: number,
    signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
    return readByteRange(url, first, last, signal);
}

export async function readProperPrefix(
    url: string,
    maxBytes: number,
    signal: AbortSignal,
) {
    const head = await request(url, signal, {
        method: "HEAD",
        cache: "no-store",
    });

    const size = Number(head.headers.get("content-length"));
    const encoding = head.headers.get("content-encoding");

    if (
        head.status !== 200 ||
        !Number.isSafeInteger(size) ||
        size < 2 ||
        (encoding && encoding.toLowerCase() !== "identity")
    ) {
        throw new DataError(
            "unsupported-response",
            "Table preview requires a known uncompressed resource size.",
        );
    }

    const length = Math.min(size - 1, maxBytes);

    return readByteRange(url, 0, length - 1, signal, size);
}
