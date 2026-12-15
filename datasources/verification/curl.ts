import { spawn } from "node:child_process";
import { once } from "node:events";
import { checkPayload, limits, origin, statusFailure, timeoutMs, type Prober } from "./probe.ts";

const headerLimit = 64 * 1024;
const userAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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
    if (status >= 200 && !(status >= 300 && status < 400 && headers.has("location"))) {
      return { status, headers, bodyOffset: offset };
    }
  }
}

export const probeCurl: Prober = async ({ kind, url }) => {
  const child = spawn("curl", [
    "--disable", "--silent", "--show-error", "--include", "--location", "--max-redirs", "5",
    "--proto", "=https", "--proto-redir", "=https", "--suppress-connect-headers", "--compressed",
    "--max-time", String(timeoutMs / 1000), "--user-agent", userAgent, "--header", "Accept: */*",
    "--header", `Origin: ${origin}`, "--referer", `${origin}/`,
    ...(kind === "range" ? ["--range", "0-15"] : []), "--", url,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(child, "close").then(([code]) => ({ code, error: undefined }), error => ({ code: null, error }));
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(0, 512);
  });

  const cap = limits[kind] + Number(kind === "json" || kind === "range");
  const bytes = Buffer.alloc(headerLimit + cap);
  let length = 0;
  let head: ReturnType<typeof responseHead>;
  let stopped = false;
  try {
    for await (const chunk of child.stdout) {
      length += chunk.copy(bytes, length);
      head ??= responseHead(bytes.subarray(0, length));
      stopped = head ? length >= head.bodyOffset + cap || head.status >= 400 : length >= headerLimit;
      if (stopped) break;
    }
  } catch (error) {
    stopped = true;
    return { reason: String(error) };
  } finally {
    if (stopped && child.exitCode === null) child.kill();
    const { error } = await exit;
    if (error) throw error;
  }

  const { code } = await exit;
  if (head) {
    const failure = statusFailure(head.status);
    if (failure) return failure;
  }
  if (!head || !stopped && code !== 0) {
    return {
      reason: !head && stopped ? "Response headers exceeded 64 KiB" : diagnostic.trim() || `curl exited with ${code}`,
      retryable: typeof code === "number" && [5, 6, 7, 16, 18, 28, 35, 52, 55, 56, 92].includes(code),
    };
  }
  const allowed = head.headers.get("access-control-allow-origin");
  if (allowed !== "*" && allowed !== origin) return { reason: "Missing compatible Access-Control-Allow-Origin" };
  const body = bytes.subarray(head.bodyOffset, Math.min(length, head.bodyOffset + cap));
  return checkPayload(kind, head.status, head.headers.get("content-type") ?? "", body);
};
