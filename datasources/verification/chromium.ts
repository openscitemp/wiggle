import { checkPayload, limits, origin, statusFailure, timeoutMs, type Prober } from "./probe.ts";

export async function openChromium(): Promise<{ probe: Prober; close: () => Promise<void> }> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH });
  try {
    const page = await browser.newPage();
    const bootstrap = `${origin}/wiggle/__data_access__/`;
    await page.route(bootstrap, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }), { times: 1 });
    await page.goto(bootstrap);

    const probe: Prober = async ({ url, kind }) => {
      const reply = await page.evaluate(async ({ url, cap, range, timeout }) => {
        try {
          const response = await fetch(url, {
            credentials: "omit",
            cache: "no-store",
            signal: AbortSignal.timeout(timeout),
            headers: range ? { Range: "bytes=0-15" } : undefined,
          });
          const reader = response.body?.getReader();
          const bytes = new Uint8Array(cap);
          let length = 0;
          if (reader) {
            try {
              while (response.ok && length < cap) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = value.subarray(0, cap - length);
                bytes.set(chunk, length);
                length += chunk.length;
              }
            } finally {
              await reader.cancel().catch(() => {});
            }
          }
          return {
            status: response.status,
            contentType: response.headers.get("content-type") ?? "",
            bytes: Array.from(bytes.subarray(0, length)),
          };
        } catch (error) {
          return { error: String(error) };
        }
      }, { url, cap: limits[kind] + Number(kind === "json" || kind === "range"), range: kind === "range", timeout: timeoutMs });
      if (reply.error !== undefined) return { reason: reply.error, retryable: true };
      return statusFailure(reply.status) ?? checkPayload(kind, reply.status, reply.contentType, Uint8Array.from(reply.bytes));
    };
    return { probe, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
