export const origin = "https://openscitemp.github.io";
export const timeoutMs = 20_000;
export const limits = {
    file: 0,
    directory: 4_096,
    json: 0,
    range: 16,
    tiff: 16,
} as const;

export type ProbeKind = keyof typeof limits;
export type Probe = { readonly url: string; readonly kind: ProbeKind };
export type Failure = {
    readonly reason: string;
    readonly status?: number;
    readonly retryable?: boolean;
    readonly timedOut?: true;
    readonly retryAfterMs?: number | undefined;
};
export type PrefixReport = {
    bytesConsumed: number;
    elapsedMs: number;
    reason?: string | undefined;
};
export type SendRequest = <T>(
    operation: () => Promise<T>,
    failureOf: (result: T) => Failure | undefined,
) => Promise<T>;
export type Prober = (
    probe: Probe,
    deadlineMs: number,
    send: SendRequest,
    reportPrefix?: (report: PrefixReport) => void,
) => Promise<Failure | undefined>;

export function requestTimeout(deadlineMs: number): Failure {
    return {
        reason: `Request timed out after ${deadlineMs} ms`,
        retryable: true,
        timedOut: true,
    };
}

function retryAfterDelay(value: string): number | undefined {
    if (/^\d+$/u.test(value))
        return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
    const gmt =
        /^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4}|[a-z]+, \d{2}-[a-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/iu;

    const asctime =
        /^[a-z]{3} [a-z]{3} (?:\d{2}| \d) \d{2}:\d{2}:\d{2} \d{4}$/iu;

    const date = gmt.test(value)
        ? Date.parse(value)
        : asctime.test(value)
          ? Date.parse(`${value} GMT`)
          : NaN;

    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export function statusFailure(
    status: number,
    retryAfter?: string | null,
): Failure | undefined {
    if (status === 204 || status === 205)
        return { reason: `HTTP ${status} has no representation` };
    if (status >= 200 && status < 300) return;
    const retryable = [408, 425, 429, 500, 502, 503, 504].includes(status);

    return {
        reason: `HTTP ${status}`,
        status,
        retryable,
        retryAfterMs:
            retryable && retryAfter ? retryAfterDelay(retryAfter) : undefined,
    };
}

export function checkMetadata(
    kind: ProbeKind,
    contentType: string,
    contentLength?: string | null,
): Failure | undefined {
    if (/^0+$/u.test(contentLength ?? ""))
        return { reason: "Response reports an empty representation" };
    const [type = ""] = contentType.split(";", 1);
    const mediaType = type.trim().toLowerCase();

    if (kind === "file" && !isDataMediaType(mediaType)) {
        return { reason: "Expected an explicit data Content-Type" };
    }

    if (kind === "json" && !isJsonMediaType(mediaType)) {
        return { reason: "Expected a JSON Content-Type" };
    }

    return undefined;
}

function isDataMediaType(type: string): boolean {
    return (
        /^[^\s/]+\/[^\s/]+$/u.test(type) &&
        type !== "text/html" &&
        type !== "application/xhtml+xml"
    );
}

function isJsonMediaType(type: string): boolean {
    return (
        (type === "application/json" ||
            /^[^\s/]+\/[^\s/]+\+json$/u.test(type)) &&
        type !== "application/problem+json"
    );
}

export function checkPrefix(
    kind: ProbeKind,
    body: Uint8Array,
): Failure | undefined {
    if (body.length !== limits[kind])
        return { reason: `Expected exactly ${limits[kind]} prefix bytes` };
    const sample = new TextDecoder().decode(body);

    if (kind === "tiff" || kind === "range") {
        if (
            !["II*\0", "II+\0", "MM\0*", "MM\0+"].includes(sample.slice(0, 4))
        ) {
            return { reason: "Missing TIFF header" };
        }
    } else if (kind === "directory") {
        if (
            !/<(?:title|h1)>\s*Index of\b/iu.test(sample) ||
            !/<a\s[^>]*href=/iu.test(sample)
        ) {
            return { reason: "Expected a public directory listing" };
        }
    }

    return undefined;
}
