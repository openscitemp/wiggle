import { spawn } from "node:child_process";
import { once } from "node:events";

export const kinds = ["file", "directory", "json", "range", "tiff"] as const;
export type ProbeKind = typeof kinds[number];
export type Probe = { readonly url: string; readonly kind: ProbeKind };
export const origin = "https://openscitemp.github.io";
export const limits: Readonly<Record<ProbeKind, number>> = {
  file: 512, directory: 64 * 1024, json: 1024 * 1024, range: 16, tiff: 16,
};

export function transientProbeError(error: string): boolean {
  return /(?:failed to fetch|timeout|timed out|connection|http (?:408|425|429|500|502|503|504)\b)/iu.test(error);
}

export function payloadError(kind: ProbeKind, status: number, contentType: string, body: Uint8Array): string | undefined {
  if (status < 200 || status >= 300 || kind === "range" && status !== 206) return "HTTP " + status;
  if (!body.length) return "Empty response";
  const text = new TextDecoder().decode(body);
  if (kind === "tiff" || kind === "range") {
    if (kind === "range" && body.length !== 16) return "Expected 16 bytes from the range request";
    return ["II*\0", "II+\0", "MM\0*", "MM\0+"].some(header => text.startsWith(header))
      ? undefined : "Missing TIFF header";
  }
  if (kind === "directory") {
    return /<(?:title|h1)>\s*Index of\b/iu.test(text) && /<a\s[^>]*href=/iu.test(text)
      ? undefined : "Expected a public directory listing";
  }
  if (kind === "json") {
    try {
      const data: unknown = JSON.parse(text);
      return !data || typeof data !== "object" || "error" in data ? "Expected provider metadata" : undefined;
    } catch {
      return "Invalid provider JSON";
    }
  }
  if (/^\s*<(?:!doctype html|html\b)/iu.test(text)
    || text.trimStart().startsWith("<") && contentType.includes("text/html")) return "Expected data, received HTML";
}

interface ResponseHead {
  readonly status: number;
  readonly headers: Headers;
  readonly bodyOffset: number;
}

export function responseHead(bytes: Buffer): ResponseHead | undefined {
  let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf("\r\n\r\n", offset);
    if (end < 0) return;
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
    if (status >= 200 && !(status < 400 && status >= 300 && headers.has("location"))) {
      return { status, headers, bodyOffset: offset };
    }
  }
}

const userAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export async function probeCurl({ url, kind }: Probe): Promise<string | undefined> {
  const program = spawn("curl", [
    "--disable", "--silent", "--show-error", "--include", "--location", "--max-redirs", "5",
    "--proto", "=https", "--proto-redir", "=https", "--suppress-connect-headers", "--compressed", "--max-time", "20",
    "--user-agent", userAgent, "--header", "Accept: */*", "--header", "Origin: " + origin, "--referer", origin + "/",
    ...(kind === "range" ? ["--range", "0-15"] : []), "--", url,
  ]);
  const exit = once(program, "close").then(([code]) => String(code)).catch(error => String(error));
  let diagnostic = "";
  program.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(0, 512);
  });
  let saved = Buffer.alloc(0);
  let head: ResponseHead | undefined;
  let truncated = false;
  let drained = false;
  try {
    for await (const chunk of program.stdout) {
      saved = Buffer.concat([saved, chunk], Math.min(saved.length + chunk.length, 64 * 1024 + limits[kind] + 1));
      head ??= responseHead(saved);
      if (head && saved.length > head.bodyOffset + limits[kind]) {
        truncated = true;
        break;
      }
      if (!head && saved.length > 64 * 1024) return "Response headers exceeded 64 KiB";
    }
    drained = !truncated;
  } catch (error) {
    return String(error);
  } finally {
    if (!drained && program.exitCode === null) program.kill();
  }
  const code = await exit;
  if (!head || !truncated && code !== "0") return diagnostic.trim() || "curl exited with " + code;
  if (head.status < 200 || head.status >= 300) return "HTTP " + head.status;
  const allowed = head.headers.get("access-control-allow-origin");
  if (allowed !== "*" && allowed !== origin) return "Missing Pages access-control-allow-origin";
  const body = saved.subarray(head.bodyOffset);
  if (kind === "json" && body.length > limits.json) return "Provider JSON exceeded 1 MiB";
  return payloadError(kind, head.status, head.headers.get("content-type") ?? "",
    kind === "range" ? body : body.subarray(0, limits[kind]));
}
