export const origin = "https://openscitemp.github.io";
export const timeoutMs = 20_000;
export const limits = { file: 0, directory: 4_096, json: 0, range: 16, tiff: 16 } as const;

export type ProbeKind = keyof typeof limits;
export type Probe = { readonly url: string; readonly kind: ProbeKind };
export type Failure = { readonly reason: string; readonly retryable?: boolean; readonly timedOut?: true };
export type PrefixReport = { bytesConsumed: number; elapsedMs: number; reason?: string };
export type Prober = (probe: Probe, deadlineMs: number, reportPrefix?: (report: PrefixReport) => void) => Promise<Failure | undefined>;

export function requestTimeout(deadlineMs: number): Failure {
  return { reason: `Request timed out after ${deadlineMs} ms`, retryable: true, timedOut: true };
}

export function statusFailure(status: number): Failure | undefined {
  if (status === 204 || status === 205) return { reason: `HTTP ${status} has no representation` };
  if (status >= 200 && status < 300) return;
  return { reason: `HTTP ${status}`, retryable: [408, 425, 429, 500, 502, 503, 504].includes(status) };
}

export function checkMetadata(kind: ProbeKind, contentType: string, contentLength?: string | null): Failure | undefined {
  if (/^0+$/u.test(contentLength ?? "")) return { reason: "HEAD reports an empty representation" };
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (kind === "file" && (!/^[^\s/]+\/[^\s/]+$/u.test(mediaType) || mediaType === "text/html" || mediaType === "application/xhtml+xml")) {
    return { reason: "Expected an explicit data Content-Type on HEAD" };
  }
  if (kind === "json" && (mediaType !== "application/json" && !/^[^\s/]+\/[^\s/]+\+json$/u.test(mediaType) || mediaType === "application/problem+json")) {
    return { reason: "Expected a JSON Content-Type on HEAD" };
  }
}

export function checkPrefix(kind: ProbeKind, body: Uint8Array): Failure | undefined {
  if (body.length !== limits[kind]) return { reason: `Expected exactly ${limits[kind]} prefix bytes` };
  const sample = new TextDecoder().decode(body);
  if (kind === "tiff" || kind === "range") {
    if (!["II*\0", "II+\0", "MM\0*", "MM\0+"].includes(sample.slice(0, 4))) {
      return { reason: "Missing TIFF header" };
    }
  } else if (kind === "directory") {
    if (!/<(?:title|h1)>\s*Index of\b/iu.test(sample) || !/<a\s[^>]*href=/iu.test(sample)) {
      return { reason: "Expected a public directory listing" };
    }
  }
}
