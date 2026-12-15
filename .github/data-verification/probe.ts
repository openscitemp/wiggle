export const origin = "https://openscitemp.github.io";
export const timeoutMs = 20_000;
export const limits = { file: 512, directory: 64 * 1024, json: 1024 * 1024, range: 16, tiff: 16 } as const;

export type ProbeKind = keyof typeof limits;
export type Probe = { readonly url: string; readonly kind: ProbeKind };
export type Failure = { readonly reason: string; readonly retryable?: boolean };
export type Prober = (probe: Probe) => Promise<Failure | undefined>;

export function statusFailure(status: number): Failure | undefined {
  if (status >= 200 && status < 300) return;
  return { reason: `HTTP ${status}`, retryable: [408, 425, 429, 500, 502, 503, 504].includes(status) };
}

export function checkPayload(kind: ProbeKind, status: number, contentType: string, body: Uint8Array): Failure | undefined {
  if (kind === "range" && (status !== 206 || body.length !== limits.range)) {
    return { reason: "Expected HTTP 206 with a 16-byte TIFF range" };
  }
  if (!body.length) return { reason: "Empty response" };
  if (kind === "json" && body.length > limits.json) return { reason: "Provider JSON exceeded 1 MiB" };
  const sample = new TextDecoder().decode(body);
  if (kind === "tiff" || kind === "range") {
    if (!["II*\0", "II+\0", "MM\0*", "MM\0+"].includes(sample.slice(0, 4))) {
      return { reason: "Missing TIFF header" };
    }
  } else if (kind === "directory") {
    if (!/<(?:title|h1)>\s*Index of\b/iu.test(sample) || !/<a\s[^>]*href=/iu.test(sample)) {
      return { reason: "Expected a public directory listing" };
    }
  } else if (kind === "json") {
    try {
      const value: unknown = JSON.parse(sample);
      if (!value || typeof value !== "object" || "error" in value) return { reason: "Expected provider metadata" };
    } catch {
      return { reason: "Invalid provider JSON" };
    }
  } else if (/^\s*<(?:!doctype html|html\b)/iu.test(sample)
    || sample.trimStart().startsWith("<") && /\btext\/html\b/iu.test(contentType)) {
    return { reason: "Expected data, received HTML" };
  }
}
